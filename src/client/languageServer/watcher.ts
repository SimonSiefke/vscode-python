// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import * as path from 'path';
import { inject, injectable } from 'inversify';
import { CancellationError, ConfigurationChangeEvent, l10n, Uri, WorkspaceFoldersChangeEvent } from 'vscode';
import { LanguageServerChangeHandler } from '../activation/common/languageServerChangeHandler';
import { IExtensionActivationService, ILanguageServerOutputChannel, LanguageServerType } from '../activation/types';
import { IApplicationShell, ICommandManager, IWorkspaceService } from '../common/application/types';
import { IFileSystem } from '../common/platform/types';
import {
    IConfigurationService,
    IDisposableRegistry,
    IExperimentService,
    IExtensions,
    IInterpreterPathService,
    InterpreterConfigurationScope,
    Resource,
} from '../common/types';
import { LanguageService } from '../common/utils/localize';
import { IEnvironmentVariablesProvider } from '../common/variables/types';
import { IInterpreterHelper, IInterpreterService } from '../interpreter/contracts';
import { IServiceContainer } from '../ioc/types';
import { traceError, traceLog } from '../logging';
import { PythonEnvironment } from '../pythonEnvironments/info';
import { JediLSExtensionManager } from './jediLSExtensionManager';
import { NoneLSExtensionManager } from './noneLSExtensionManager';
import { PylanceLSExtensionManager } from './pylanceLSExtensionManager';
import { ILanguageServerExtensionManager, ILanguageServerWatcher } from './types';
import { sendTelemetryEvent } from '../telemetry';
import { EventName } from '../telemetry/constants';
import { StopWatch } from '../common/utils/stopWatch';

interface LanguageServerLifetime {
    readonly key: string;
    retirement?: Promise<void>;
}

/**
 * The manager that a lifecycle transition settled on, and its start, which continues after the transition's turn.
 */
interface LanguageServerActivation {
    readonly languageServer: ILanguageServerExtensionManager;
    readonly ready: Promise<void>;
}

/**
 * A configuration change refreshes each workspace folder in turn, and the first folder that switches already publishes
 * the new type. Every folder of the change compares its setting with the type from before the change instead.
 */
interface LanguageServerSettingChange {
    previousType?: LanguageServerType;
    // Pylance and None serve every folder, so a later folder of the change must not stop the server that an earlier
    // folder of the change started.
    readonly started: Set<ILanguageServerExtensionManager>;
}

@injectable()
/**
 * The Language Server Watcher class implements the ILanguageServerWatcher interface, which is the one-stop shop for language server activation.
 */
export class LanguageServerWatcher implements IExtensionActivationService, ILanguageServerWatcher {
    public readonly supportedWorkspaceTypes = { untrustedWorkspace: true, virtualWorkspace: true };

    languageServerExtensionManager: ILanguageServerExtensionManager | undefined;

    languageServerType: LanguageServerType;

    private workspaceInterpreters: Map<string, PythonEnvironment | undefined>;

    // In a multiroot workspace scenario we may have multiple language servers running:
    // When using Jedi, there will be one language server per workspace folder.
    // When using Pylance, there will only be one language server for the project.
    private workspaceLanguageServers: Map<string, ILanguageServerExtensionManager | undefined>;

    private readonly activeLanguageServers = new Map<ILanguageServerExtensionManager, LanguageServerLifetime>();

    // Settles when every lifecycle transition queued so far has finished its turn. See runTransition.
    private transitions: Promise<void> = Promise.resolve();

    private shutdown?: Promise<void>;

    private registered = false;

    constructor(
        @inject(IServiceContainer) private readonly serviceContainer: IServiceContainer,
        @inject(ILanguageServerOutputChannel) private readonly lsOutputChannel: ILanguageServerOutputChannel,
        @inject(IConfigurationService) private readonly configurationService: IConfigurationService,
        @inject(IExperimentService) private readonly experimentService: IExperimentService,
        @inject(IInterpreterHelper) private readonly interpreterHelper: IInterpreterHelper,
        @inject(IInterpreterPathService) private readonly interpreterPathService: IInterpreterPathService,
        @inject(IInterpreterService) private readonly interpreterService: IInterpreterService,
        @inject(IEnvironmentVariablesProvider) private readonly environmentService: IEnvironmentVariablesProvider,
        @inject(IWorkspaceService) private readonly workspaceService: IWorkspaceService,
        @inject(ICommandManager) private readonly commandManager: ICommandManager,
        @inject(IFileSystem) private readonly fileSystem: IFileSystem,
        @inject(IExtensions) private readonly extensions: IExtensions,
        @inject(IApplicationShell) readonly applicationShell: IApplicationShell,
        @inject(IDisposableRegistry) readonly disposables: IDisposableRegistry,
    ) {
        this.workspaceInterpreters = new Map();
        this.workspaceLanguageServers = new Map();
        this.languageServerType = this.configurationService.getSettings().languageServer;
        this.disposables.push({
            dispose: () => {
                if (!this.shutdown) {
                    this.shutdown = this.disposeLanguageServers();
                }
                return this.shutdown;
            },
        });
    }

    // IExtensionActivationService

    public async activate(resource?: Resource, startupStopWatch?: StopWatch): Promise<void> {
        this.register();
        // Use the type when this activation's turn comes, which includes any switch that was queued before it.
        await this.runTransition(() =>
            this.startAndGetLanguageServer(this.languageServerType, resource, startupStopWatch),
        );
    }

    // ILanguageServerWatcher
    public async startLanguageServer(
        languageServerType: LanguageServerType,
        resource?: Resource,
        startupStopWatch?: StopWatch,
    ): Promise<void> {
        await this.runTransition(() => this.startAndGetLanguageServer(languageServerType, resource, startupStopWatch));
    }

    /**
     * Runs language server lifecycle transitions one at a time, in call order. These are activation, settings,
     * extension and interpreter changes, workspace folder removal, restarts and the start fallback of get().
     * Each transition reads the type, managers and interpreters when its turn comes, so it never acts on a decision
     * that an earlier transition has made stale. A turn stops and disposes the old manager before it creates the
     * new one, so the new manager registers Restart Language Server only after the old manager has released it.
     *
     * Starting the new server, or reporting that it is unavailable, continues after the turn. A start that never
     * completes does not hold up later transitions or shutdown. If a later transition retires the manager, the
     * manager is closed and disposes a client that finishes starting late instead of publishing it.
     *
     * Shutdown does not wait for the queue. Transitions that are queued or requested after it do nothing.
     */
    private async runTransition(
        transition: () => Promise<LanguageServerActivation | undefined>,
    ): Promise<ILanguageServerExtensionManager | undefined> {
        if (this.shutdown) {
            return undefined;
        }
        const turn = this.transitions.then(() => (this.shutdown ? undefined : transition()));
        this.transitions = turn.then(
            () => undefined,
            () => undefined,
        );
        const activation = await turn;
        await activation?.ready;
        return activation?.languageServer;
    }

    public register(): void {
        if (!this.registered && !this.shutdown) {
            this.registered = true;
            this.disposables.push(
                this.workspaceService.onDidChangeConfiguration(this.onDidChangeConfiguration.bind(this)),
            );

            this.disposables.push(
                this.workspaceService.onDidChangeWorkspaceFolders(this.onDidChangeWorkspaceFolders.bind(this)),
            );

            this.disposables.push(
                this.interpreterService.onDidChangeInterpreterInformation(this.onDidChangeInterpreterInformation, this),
            );

            if (this.workspaceService.isTrusted) {
                this.disposables.push(this.interpreterPathService.onDidChange(this.onDidChangeInterpreter.bind(this)));
            }

            this.disposables.push(
                this.extensions.onDidChange(async () => {
                    await this.extensionsChangeHandler();
                }),
            );

            this.disposables.push(
                new LanguageServerChangeHandler(
                    this.languageServerType,
                    this.extensions,
                    this.applicationShell,
                    this.commandManager,
                    this.workspaceService,
                    this.configurationService,
                ),
            );
        }
    }

    /**
     * Runs in a transition's turn (see runTransition). Returns once the manager exists and its start has begun.
     */
    private async startAndGetLanguageServer(
        languageServerType: LanguageServerType,
        resource?: Resource,
        startupStopWatch?: StopWatch,
    ): Promise<LanguageServerActivation | undefined> {
        const lsResource = this.getWorkspaceUri(resource);
        const currentInterpreter = this.workspaceInterpreters.get(lsResource.fsPath);
        const interpreter = await this.interpreterService?.getActiveInterpreter(resource);
        if (this.shutdown) {
            return undefined;
        }

        // Destroy the old language server if it's different.
        if (currentInterpreter && interpreter !== currentInterpreter) {
            await this.stopLanguageServer(lsResource);
            if (this.shutdown) {
                return undefined;
            }
        }

        // If the interpreter is Python 2 and the LS setting is explicitly set to Jedi, turn it off.
        // If set to Default, use Pylance.
        let serverType = languageServerType;
        if (interpreter && (interpreter.version?.major ?? 0) < 3) {
            if (serverType === LanguageServerType.Jedi) {
                serverType = LanguageServerType.None;
            } else if (this.getCurrentLanguageServerTypeIsDefault()) {
                serverType = LanguageServerType.Node;
            }
        }

        if (
            !this.workspaceService.isTrusted &&
            serverType !== LanguageServerType.Node &&
            serverType !== LanguageServerType.None
        ) {
            traceLog(LanguageService.untrustedWorkspaceMessage);
            serverType = LanguageServerType.None;
        }

        // If the language server type is Pylance or None,
        // We only need to instantiate the language server once, even in multiroot workspace scenarios,
        // so we only need one language server extension manager.
        const key = this.getWorkspaceKey(resource, serverType);
        const languageServer = this.workspaceLanguageServers.get(key);
        if ((serverType === LanguageServerType.Node || serverType === LanguageServerType.None) && languageServer) {
            logStartup(serverType, lsResource);
            return { languageServer, ready: Promise.resolve() };
        }
        if (languageServer) {
            // Replace this workspace folder's Jedi server instead of leaving it running without an owner.
            await this.retireLanguageServer(languageServer);
            if (this.shutdown) {
                return undefined;
            }
        }

        // Instantiate the language server extension manager.
        const languageServerExtensionManager = this.createLanguageServer(serverType);
        this.activeLanguageServers.set(languageServerExtensionManager, { key });
        this.workspaceLanguageServers.set(key, languageServerExtensionManager);

        if (languageServerExtensionManager.canStartLanguageServer(interpreter)) {
            // Start the language server.
            if (startupStopWatch) {
                // It means that startup is triggering this code, track time it takes since startup to activate this code.
                sendTelemetryEvent(EventName.LANGUAGE_SERVER_TRIGGER_TIME, startupStopWatch.elapsedTime, {
                    triggerTime: startupStopWatch.elapsedTime,
                });
            }
            // Publish the type and interpreter now, so that later transitions build on this one.
            logStartup(languageServerType, lsResource);
            this.languageServerType = languageServerType;
            this.workspaceInterpreters.set(lsResource.fsPath, interpreter);
            return {
                languageServer: languageServerExtensionManager,
                ready: languageServerExtensionManager.startLanguageServer(lsResource, interpreter),
            };
        }
        return {
            languageServer: languageServerExtensionManager,
            ready: languageServerExtensionManager.languageServerNotAvailable(),
        };
    }

    public async restartLanguageServers(): Promise<void> {
        this.workspaceLanguageServers.forEach(async (_, resourceString) => {
            sendTelemetryEvent(EventName.LANGUAGE_SERVER_RESTART, undefined, { reason: 'notebooksExperiment' });
            const resource = Uri.parse(resourceString);
            await this.runTransition(async () => {
                await this.stopLanguageServer(resource);
                return this.startAndGetLanguageServer(this.languageServerType, resource);
            });
        });
    }

    public async get(resource?: Resource): Promise<ILanguageServerExtensionManager> {
        const key = this.getWorkspaceKey(resource, this.languageServerType);
        let languageServerExtensionManager = this.workspaceLanguageServers.get(key);

        if (!languageServerExtensionManager) {
            languageServerExtensionManager = await this.runTransition(async () => {
                // An earlier transition may have created the manager while this one waited for its turn.
                const languageServer = this.workspaceLanguageServers.get(
                    this.getWorkspaceKey(resource, this.languageServerType),
                );
                return languageServer
                    ? { languageServer, ready: Promise.resolve() }
                    : this.startAndGetLanguageServer(this.languageServerType, resource);
            });
        }

        if (!languageServerExtensionManager || this.shutdown) {
            throw new CancellationError();
        }
        return languageServerExtensionManager;
    }

    // Private methods

    private async stopLanguageServer(resource?: Resource): Promise<void> {
        const key = this.getWorkspaceKey(resource, this.languageServerType);
        const languageServerExtensionManager = this.workspaceLanguageServers.get(key);

        if (languageServerExtensionManager) {
            await this.retireLanguageServer(languageServerExtensionManager);
        }
    }

    /**
     * Stops and disposes a manager. Shutdown, which does not wait for the transition queue, shares a retirement
     * that a transition has already started.
     */
    private async retireLanguageServer(languageServer: ILanguageServerExtensionManager): Promise<void> {
        const lifetime = this.activeLanguageServers.get(languageServer);
        if (!lifetime) {
            return;
        }
        if (!lifetime.retirement) {
            lifetime.retirement = this.stopAndDisposeLanguageServer(languageServer, lifetime);
        }
        await lifetime.retirement;
    }

    private async stopAndDisposeLanguageServer(
        languageServer: ILanguageServerExtensionManager,
        lifetime: LanguageServerLifetime,
    ): Promise<void> {
        // Prevent reentrant retirement before the retirement promise is assigned.
        await Promise.resolve();
        let stopped = false;
        try {
            await languageServer.stopLanguageServer();
            stopped = true;
        } finally {
            if (stopped || this.shutdown) {
                this.activeLanguageServers.delete(languageServer);
                if (this.workspaceLanguageServers.get(lifetime.key) === languageServer) {
                    this.workspaceLanguageServers.delete(lifetime.key);
                }
                languageServer.dispose();
            } else {
                // Keep the manager and its Restart Language Server command. A later refresh replaces the manager,
                // and shutdown releases it. The proxy has already dropped the companion API, so a retry cannot
                // stop the companion again.
                lifetime.retirement = undefined;
            }
        }
    }

    private async disposeLanguageServers(): Promise<void> {
        this.workspaceLanguageServers.clear();
        this.workspaceInterpreters.clear();
        await Promise.all(
            [...this.activeLanguageServers.keys()].map(async (languageServer) => {
                try {
                    await this.retireLanguageServer(languageServer);
                } catch (error) {
                    traceError('Failed to stop language server during extension shutdown', error);
                }
            }),
        );
    }

    private createLanguageServer(languageServerType: LanguageServerType): ILanguageServerExtensionManager {
        let lsManager: ILanguageServerExtensionManager;
        switch (languageServerType) {
            case LanguageServerType.Jedi:
                lsManager = new JediLSExtensionManager(
                    this.serviceContainer,
                    this.lsOutputChannel,
                    this.experimentService,
                    this.workspaceService,
                    this.configurationService,
                    this.interpreterPathService,
                    this.interpreterService,
                    this.environmentService,
                    this.commandManager,
                );
                break;
            case LanguageServerType.Node:
                lsManager = new PylanceLSExtensionManager(
                    this.serviceContainer,
                    this.lsOutputChannel,
                    this.experimentService,
                    this.workspaceService,
                    this.configurationService,
                    this.interpreterPathService,
                    this.interpreterService,
                    this.environmentService,
                    this.commandManager,
                    this.fileSystem,
                    this.extensions,
                    this.applicationShell,
                );
                break;
            case LanguageServerType.None:
            default:
                lsManager = new NoneLSExtensionManager();
                break;
        }

        return lsManager;
    }

    private async refreshLanguageServer(
        resource?: Resource,
        forced?: boolean,
        change?: LanguageServerSettingChange,
    ): Promise<void> {
        await this.runTransition(() => this.applyLanguageServerSetting(resource, forced, change));
    }

    // Runs in a transition's turn (see runTransition).
    private async applyLanguageServerSetting(
        resource?: Resource,
        forced?: boolean,
        change: LanguageServerSettingChange = { started: new Set() },
    ): Promise<LanguageServerActivation | undefined> {
        const lsResource = this.getWorkspaceUri(resource);
        const languageServerType = this.configurationService.getSettings(lsResource).languageServer;
        if (change.previousType === undefined) {
            change.previousType = this.languageServerType;
        }

        if (languageServerType !== change.previousType || forced) {
            const previous = this.workspaceLanguageServers.get(this.getWorkspaceKey(resource, change.previousType));
            if (previous && !change.started.has(previous)) {
                await this.retireLanguageServer(previous);
            }
            const activation = await this.startAndGetLanguageServer(languageServerType, lsResource);
            if (activation) {
                change.started.add(activation.languageServer);
            }
            return activation;
        }
        return undefined;
    }

    private getCurrentLanguageServerTypeIsDefault(): boolean {
        return this.configurationService.getSettings().languageServerIsDefault;
    }

    // Watch for settings changes.
    private async onDidChangeConfiguration(event: ConfigurationChangeEvent): Promise<void> {
        const workspacesUris = this.workspaceService.workspaceFolders?.map((workspace) => workspace.uri) ?? [];
        // The refreshes of the folders are queued back to back and share the type from before the change.
        const change: LanguageServerSettingChange = { started: new Set() };

        workspacesUris.forEach(async (resource) => {
            if (event.affectsConfiguration(`python.languageServer`, resource)) {
                await this.refreshLanguageServer(resource, false, change);
            } else if (event.affectsConfiguration(`python.analysis.pylanceLspClientEnabled`, resource)) {
                await this.refreshLanguageServer(resource, /* forced */ true, change);
            }
        });
    }

    // Watch for interpreter changes.
    private async onDidChangeInterpreter(event: InterpreterConfigurationScope): Promise<void> {
        await this.runTransition(async () => {
            if (this.languageServerType === LanguageServerType.Node) {
                // Pylance client already handles interpreter changes, so restarting LS can be skipped.
                return undefined;
            }
            // Reactivate the language server (if in a multiroot workspace scenario, pick the correct one).
            return this.startAndGetLanguageServer(this.languageServerType, event.uri);
        });
    }

    // Watch for interpreter information changes.
    private async onDidChangeInterpreterInformation(info: PythonEnvironment): Promise<void> {
        if (!info.envPath || info.envPath === '') {
            return;
        }

        // Find the interpreter and workspace that got updated (if any).
        const iterator = this.workspaceInterpreters.entries();

        let result = iterator.next();
        let done = result.done || false;

        while (!done) {
            const [resourcePath, interpreter] = result.value as [string, PythonEnvironment | undefined];
            const resource = Uri.parse(resourcePath);

            // Restart the language server if the interpreter path changed (#18995).
            if (info.envPath === interpreter?.envPath && info.path !== interpreter?.path) {
                await this.activate(resource);
                done = true;
            } else {
                result = iterator.next();
                done = result.done || false;
            }
        }
    }

    // Watch for extension changes.
    private async extensionsChangeHandler(): Promise<void> {
        await this.runTransition(async () => {
            const languageServerType = this.configurationService.getSettings().languageServer;

            if (languageServerType !== this.languageServerType) {
                return this.applyLanguageServerSetting();
            }
            return undefined;
        });
    }

    // Watch for workspace folder changes.
    private async onDidChangeWorkspaceFolders(event: WorkspaceFoldersChangeEvent): Promise<void> {
        if (!event.removed.length) {
            return;
        }
        await this.runTransition(async () => {
            // Since Jedi is the only language server type where we instantiate multiple language servers,
            // Make sure to dispose of them only in that scenario.
            if (this.languageServerType === LanguageServerType.Jedi) {
                for (const workspace of event.removed) {
                    await this.stopLanguageServer(workspace.uri);
                }
            }
            return undefined;
        });
    }

    // Get the workspace Uri for the given resource, in order to query this.workspaceInterpreters and this.workspaceLanguageServers.
    private getWorkspaceUri(resource?: Resource): Uri {
        let uri;

        if (resource) {
            uri = this.workspaceService.getWorkspaceFolder(resource)?.uri;
        } else {
            uri = this.interpreterHelper.getActiveWorkspaceUri(resource)?.folderUri;
        }

        return uri ?? Uri.parse('default');
    }

    // Get the key used to identify which language server extension manager is associated to which workspace.
    // When using Pylance or having no LS enabled, we return a static key since there should only be one LS extension manager for these LS types.
    private getWorkspaceKey(resource: Resource | undefined, languageServerType: LanguageServerType): string {
        switch (languageServerType) {
            case LanguageServerType.Node:
                return 'Pylance';
            case LanguageServerType.None:
                return 'None';
            default:
                return this.getWorkspaceUri(resource).fsPath;
        }
    }
}

function logStartup(languageServerType: LanguageServerType, resource: Uri): void {
    let outputLine;
    const basename = path.basename(resource.fsPath);

    switch (languageServerType) {
        case LanguageServerType.Jedi:
            outputLine = l10n.t('Starting Jedi language server for {0}.', basename);
            break;
        case LanguageServerType.Node:
            outputLine = LanguageService.startingPylance;
            break;
        case LanguageServerType.None:
            outputLine = LanguageService.startingNone;
            break;
        default:
            throw new Error(`Unknown language server type: ${languageServerType}`);
    }
    traceLog(outputLine);
}

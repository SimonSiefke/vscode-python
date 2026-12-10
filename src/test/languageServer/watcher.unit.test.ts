// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import * as assert from 'assert';
import * as sinon from 'sinon';
import * as TypeMoq from 'typemoq';
import {
    CancellationError,
    ConfigurationChangeEvent,
    ConfigurationTarget,
    Extension,
    Uri,
    WorkspaceFolder,
    WorkspaceFoldersChangeEvent,
} from 'vscode';
import { LanguageClient } from 'vscode-languageclient/node';
import { Commands } from '../../client/activation/commands';
import { JediLanguageClientFactory } from '../../client/activation/jedi/languageClientFactory';
import { JediLanguageServerManager } from '../../client/activation/jedi/manager';
import { NodeLanguageClientFactory } from '../../client/activation/node/languageClientFactory';
import { NodeLanguageServerManager } from '../../client/activation/node/manager';
import { PylanceApi } from '../../client/activation/node/pylanceApi';
import { ILanguageServerOutputChannel, LanguageServerType } from '../../client/activation/types';
import { IApplicationShell, ICommandManager, IWorkspaceService } from '../../client/common/application/types';
import { PYLANCE_EXTENSION_ID } from '../../client/common/constants';
import { IFileSystem } from '../../client/common/platform/types';
import {
    IConfigurationService,
    IPythonSettings,
    IDisposable,
    IExperimentService,
    IExtensions,
    IInterpreterPathService,
    Resource,
} from '../../client/common/types';
import { createDeferred } from '../../client/common/utils/async';
import { LanguageService } from '../../client/common/utils/localize';
import { Architecture } from '../../client/common/utils/platform';
import { IEnvironmentVariablesProvider } from '../../client/common/variables/types';
import { IInterpreterHelper, IInterpreterService } from '../../client/interpreter/contracts';
import { IServiceContainer } from '../../client/ioc/types';
import { JediLSExtensionManager } from '../../client/languageServer/jediLSExtensionManager';
import { NoneLSExtensionManager } from '../../client/languageServer/noneLSExtensionManager';
import { PylanceLSExtensionManager } from '../../client/languageServer/pylanceLSExtensionManager';
import { ILanguageServerExtensionManager } from '../../client/languageServer/types';
import { LanguageServerWatcher } from '../../client/languageServer/watcher';
import * as Logging from '../../client/logging';
import { EnvironmentType, PythonEnvironment } from '../../client/pythonEnvironments/info';

type Restartable = { restartLanguageServer(): Promise<void> };

// The private method that each lifecycle transition uses to create or reuse a language server.
type StartAndGet = { startAndGetLanguageServer(...args: unknown[]): Promise<unknown> };

suite('Language server watcher lifetime', () => {
    const sandbox = sinon.createSandbox();

    // What the interpreter lookups after an interpreter change return. InterpreterService returns the last
    // known interpreter when a lookup takes longer than 100 ms.
    const lookupModels = {
        previous: 'later lookups return the previous interpreter',
        changed: 'later lookups return the changed interpreter',
        new: 'each lookup returns a new interpreter',
    };

    teardown(() => sandbox.restore());

    function createWatcher(
        languageServer = LanguageServerType.None,
        pylance?: Partial<Extension<PylanceApi>>,
        {
            applicationShell = TypeMoq.Mock.ofType<IApplicationShell>().object,
            multiRoot = false,
        }: { applicationShell?: IApplicationShell; multiRoot?: boolean } = {},
    ) {
        const disposables: IDisposable[] = [];
        const resource = Uri.file('/project');
        const otherResource = Uri.file('/other');
        const firstInterpreter: PythonEnvironment = {
            path: '/python/one',
            architecture: Architecture.x64,
            sysPrefix: '/python',
            envType: EnvironmentType.Venv,
            version: { raw: '3.11.0', major: 3, minor: 11, patch: 0, build: [], prerelease: [] },
        };
        let interpreter = firstInterpreter;
        let interpreterNumber = 1;
        let lookupInterpreter = async (_resource?: Resource): Promise<PythonEnvironment> => interpreter;
        const subscription = () => ({ dispose: () => {} });
        const interpreterService = TypeMoq.Mock.ofType<IInterpreterService>();
        interpreterService
            .setup((s) => s.getActiveInterpreter(TypeMoq.It.isAny()))
            .returns((lookupResource: Resource) => lookupInterpreter(lookupResource));
        interpreterService
            .setup((s) => s.onDidChangeInterpreterInformation(TypeMoq.It.isAny(), TypeMoq.It.isAny()))
            .returns(subscription);
        const workspace = TypeMoq.Mock.ofType<IWorkspaceService>();
        const workspaceFolders = [
            { uri: resource, name: 'project', index: 0 },
            { uri: otherResource, name: 'other', index: 1 },
        ];
        workspace.setup((w) => w.workspaceFolders).returns(() => workspaceFolders.slice(0, multiRoot ? 2 : 1));
        workspace.setup((w) => w.isTrusted).returns(() => true);
        workspace
            .setup((w) => w.getWorkspaceFolder(TypeMoq.It.isAny()))
            .returns((uri: Uri) => workspaceFolders.find((folder) => folder.uri.fsPath === uri?.fsPath));
        workspace.setup((w) => w.onDidGrantWorkspaceTrust(TypeMoq.It.isAny())).returns(subscription);
        workspace.setup((w) => w.onDidChangeConfiguration(TypeMoq.It.isAny())).returns(subscription);
        workspace.setup((w) => w.onDidChangeWorkspaceFolders(TypeMoq.It.isAny())).returns(subscription);
        const interpreterPath = TypeMoq.Mock.ofType<IInterpreterPathService>();
        interpreterPath.setup((i) => i.onDidChange(TypeMoq.It.isAny())).returns(subscription);
        // activate(undefined) from an interpreter path change resolves to the active workspace folder.
        const interpreterHelper = TypeMoq.Mock.ofType<IInterpreterHelper>();
        interpreterHelper
            .setup((h) => h.getActiveWorkspaceUri(TypeMoq.It.isAny()))
            .returns(() => ({ folderUri: resource, configTarget: ConfigurationTarget.WorkspaceFolder }));
        const environment = TypeMoq.Mock.ofType<IEnvironmentVariablesProvider>();
        environment.setup((e) => e.onDidEnvironmentVariablesChange).returns(() => subscription);
        const settings = TypeMoq.Mock.ofType<IPythonSettings>();
        settings.setup((s) => s.languageServer).returns(() => languageServer);
        settings.setup((s) => s.languageServerIsDefault).returns(() => false);
        settings.setup((s) => s.autoComplete).returns(() => ({ extraPaths: [] }));
        const configuration = TypeMoq.Mock.ofType<IConfigurationService>();
        configuration.setup((c) => c.getSettings(TypeMoq.It.isAny())).returns(() => settings.object);
        // Like VS Code, registering a command id that is still registered throws.
        const registeredCommands = new Map<string, () => void>();
        const commands = ({
            registerCommand: (id: string, run: () => void) => {
                if (registeredCommands.has(id)) {
                    throw new Error(`command '${id}' already exists`);
                }
                registeredCommands.set(id, run);
                return {
                    dispose: () => {
                        if (registeredCommands.get(id) === run) {
                            registeredCommands.delete(id);
                        }
                    },
                };
            },
        } as unknown) as ICommandManager;
        const extensions = TypeMoq.Mock.ofType<IExtensions>();
        extensions.setup((x) => x.getExtension(PYLANCE_EXTENSION_ID)).returns(() => pylance as Extension<PylanceApi>);
        extensions.setup((x) => x.onDidChange(TypeMoq.It.isAny())).returns(subscription);
        const watcher = new LanguageServerWatcher(
            TypeMoq.Mock.ofType<IServiceContainer>().object,
            TypeMoq.Mock.ofType<ILanguageServerOutputChannel>().object,
            configuration.object,
            TypeMoq.Mock.ofType<IExperimentService>().object,
            interpreterHelper.object,
            interpreterPath.object,
            interpreterService.object,
            environment.object,
            workspace.object,
            commands,
            TypeMoq.Mock.ofType<IFileSystem>().object,
            extensions.object,
            applicationShell,
            disposables,
        );
        // VS Code notifies the watcher once, and the watcher refreshes every workspace folder without waiting.
        // Resolves when all of those refreshes have completed.
        function notifyConfigurationChange(changedSection: string): Promise<unknown> {
            const refreshes = sandbox.spy(
                (watcher as unknown) as { refreshLanguageServer(...args: unknown[]): Promise<void> },
                'refreshLanguageServer',
            );
            try {
                watcher['onDidChangeConfiguration'](({
                    affectsConfiguration: (section: string) => section === changedSection,
                } as unknown) as ConfigurationChangeEvent);
            } finally {
                refreshes.restore();
            }
            return Promise.all(refreshes.returnValues);
        }
        return {
            watcher,
            disposables,
            resource,
            otherResource,
            changeInterpreter: () => {
                interpreter = { ...firstInterpreter, path: `/python/${++interpreterNumber}` };
            },
            // The next lookup returns a changed interpreter. See lookupModels for the later lookups.
            changeInterpreterForActivation: (laterLookups: keyof typeof lookupModels) => {
                const previous = interpreter;
                const changed = { ...firstInterpreter, path: `/python/${++interpreterNumber}` };
                let lookups = 0;
                lookupInterpreter = async () => {
                    lookups += 1;
                    if (lookups === 1 || laterLookups === 'changed') {
                        return changed;
                    }
                    return laterLookups === 'previous'
                        ? previous
                        : { ...firstInterpreter, path: `/python/${++interpreterNumber}` };
                };
            },
            setInterpreterLookup: (lookup: (resource?: Resource) => Promise<PythonEnvironment>) => {
                lookupInterpreter = lookup;
            },
            setLanguageServer: (type: LanguageServerType) => {
                languageServer = type;
            },
            // The refresh that a python.languageServer configuration change runs for the workspace folder.
            changeLanguageServer: (type: LanguageServerType): Promise<void> => {
                languageServer = type;
                return watcher['refreshLanguageServer'](resource);
            },
            removeFolder: (uri: Uri): Promise<void> =>
                watcher['onDidChangeWorkspaceFolders'](({
                    added: [],
                    removed: workspaceFolders.filter((folder) => folder.uri.fsPath === uri.fsPath),
                } as unknown) as WorkspaceFoldersChangeEvent),
            // A python.languageServer change. See notifyConfigurationChange.
            changeLanguageServerSetting: (type: LanguageServerType): Promise<unknown> => {
                languageServer = type;
                return notifyConfigurationChange('python.languageServer');
            },
            // A python.analysis.pylanceLspClientEnabled change, which restarts the language server.
            changePylanceLspClientSetting: (): Promise<unknown> =>
                notifyConfigurationChange('python.analysis.pylanceLspClientEnabled'),
            hasRestart: () => registeredCommands.has(Commands.RestartLS),
            restart: () => {
                const run = registeredCommands.get(Commands.RestartLS);
                assert.ok(run);
                run();
            },
        };
    }

    function createCompanion() {
        return { isEnabled: () => true, start: sandbox.stub().resolves(), stop: sandbox.stub().resolves() };
    }

    function companionExtension(client: ReturnType<typeof createCompanion>): Partial<Extension<PylanceApi>> {
        return ({
            packageJSON: { version: '1' },
            exports: { client },
            isActive: true,
        } as unknown) as Partial<Extension<PylanceApi>>;
    }

    function createNativeClient(start: () => Promise<void> = async () => {}) {
        return {
            onNotification: () => {},
            onTelemetry: () => {},
            onRequest: () => ({ dispose: () => {} }),
            sendNotification: async () => {},
            stop: sandbox.stub().resolves(),
            dispose: sandbox.stub().resolves(),
            start: sandbox.spy(start),
        };
    }

    /**
     * Each Jedi manager gets its own client. The first client's stop waits for releaseFirstStop.
     */
    function createJediClients() {
        const clients: ReturnType<typeof createNativeClient>[] = [];
        const firstStopEntered = createDeferred();
        const releaseFirstStop = createDeferred();
        const factory = sandbox
            .stub(JediLanguageClientFactory.prototype, 'createLanguageClient')
            .callsFake(async () => {
                const client = createNativeClient();
                if (!clients.length) {
                    client.stop.callsFake(async () => {
                        firstStopEntered.resolve();
                        await releaseFirstStop.promise;
                    });
                }
                clients.push(client);
                return (client as unknown) as LanguageClient;
            });
        // Clients that started and were neither stopped nor disposed.
        const live = () =>
            clients.filter((client) => client.start.called && !client.stop.called && !client.dispose.called);
        return { clients, factory, firstStopEntered, releaseFirstStop, live };
    }

    function assertActiveServer(
        watcher: LanguageServerWatcher,
        activeServer: ILanguageServerExtensionManager,
        type: LanguageServerType,
        keys: string[],
    ) {
        assert.strictEqual(watcher.languageServerType, type);
        assert.deepStrictEqual([...watcher['activeLanguageServers'].keys()], [activeServer]);
        assert.deepStrictEqual([...watcher['workspaceLanguageServers'].keys()], keys);
    }

    function serverManager(languageServer: ILanguageServerExtensionManager): unknown {
        return ((languageServer as unknown) as { serverManager: unknown }).serverManager;
    }

    /**
     * Runs the registered Restart Language Server command and returns the server manager that it restarts.
     */
    function restartCommandOwner(restart: () => void): unknown {
        const jediRestart = sandbox
            .stub((JediLanguageServerManager.prototype as unknown) as Restartable, 'restartLanguageServer')
            .resolves();
        const nodeRestart = sandbox
            .stub((NodeLanguageServerManager.prototype as unknown) as Restartable, 'restartLanguageServer')
            .resolves();
        try {
            restart();
        } finally {
            jediRestart.restore();
            nodeRestart.restore();
        }
        const calls = [...jediRestart.getCalls(), ...nodeRestart.getCalls()];
        assert.strictEqual(calls.length, 1);
        return calls[0].thisValue;
    }

    test('Replacing a language server does not grow the session disposal registry', async () => {
        const { watcher, disposables, resource, changeInterpreter } = createWatcher();
        try {
            await watcher.startLanguageServer(LanguageServerType.None, resource);
            let activeServer = await watcher.get(resource);
            const registeredDisposables = disposables.length;
            for (let replacement = 0; replacement < 3; replacement += 1) {
                changeInterpreter();
                await watcher.startLanguageServer(LanguageServerType.None, resource);
                const nextServer = await watcher.get(resource);
                assert.notStrictEqual(nextServer, activeServer);
                assert.deepStrictEqual([...watcher['activeLanguageServers'].keys()], [nextServer]);
                activeServer = nextServer;
            }
            assert.strictEqual(disposables.length, registeredDisposables);
        } finally {
            await Promise.all(disposables.map((disposable) => disposable.dispose()));
        }
        assert.strictEqual(watcher['activeLanguageServers'].size, 0);
    });

    test('Repeated Pylance/None switches release every retired manager', async () => {
        const companion = createCompanion();
        const { watcher, disposables, resource, changeLanguageServer } = createWatcher(
            LanguageServerType.Node,
            companionExtension(companion),
        );
        try {
            watcher.register();
            await watcher.startLanguageServer(LanguageServerType.Node, resource);
            const registeredDisposables = disposables.length;
            const retired = new Set<ILanguageServerExtensionManager>();
            for (let cycle = 0; cycle < 17; cycle += 1) {
                retired.add(await watcher.get(resource));
                await changeLanguageServer(LanguageServerType.None);
                retired.add(await watcher.get(resource));
                await changeLanguageServer(LanguageServerType.Node);
            }
            const activeServer = await watcher.get(resource);
            assert.strictEqual(retired.size, 34);
            assert.ok(!retired.has(activeServer));
            assert.deepStrictEqual([...watcher['activeLanguageServers'].keys()], [activeServer]);
            assert.deepStrictEqual([...watcher['workspaceLanguageServers'].keys()], ['Pylance']);
            assert.strictEqual(disposables.length, registeredDisposables);
            sinon.assert.callCount(companion.start, 18);
            sinon.assert.callCount(companion.stop, 17);
        } finally {
            await Promise.all(disposables.map((disposable) => disposable.dispose()));
        }
        sinon.assert.callCount(companion.stop, 18);
        assert.strictEqual(watcher['activeLanguageServers'].size, 0);
    });

    test('Session disposal cleans up the active server without stopping an old server again', async () => {
        const { watcher, disposables, resource, changeInterpreter } = createWatcher();
        const stop = sandbox.spy(NoneLSExtensionManager.prototype, 'stopLanguageServer');
        const dispose = sandbox.spy(NoneLSExtensionManager.prototype, 'dispose');
        try {
            await watcher.startLanguageServer(LanguageServerType.None, resource);
            const oldServer = await watcher.get(resource);

            changeInterpreter();
            await watcher.startLanguageServer(LanguageServerType.None, resource);
            const activeServer = await watcher.get(resource);
            assert.notStrictEqual(oldServer, activeServer);
            assert.strictEqual(stop.callCount, 1);
            assert.strictEqual(stop.firstCall.thisValue, oldServer);
            assert.strictEqual(dispose.callCount, 1);
            assert.strictEqual(dispose.firstCall.thisValue, oldServer);

            await Promise.all(disposables.map((disposable) => disposable.dispose()));
            assert.strictEqual(stop.callCount, 2);
            assert.strictEqual(stop.secondCall.thisValue, activeServer);
            assert.strictEqual(dispose.callCount, 2);
            assert.strictEqual(dispose.secondCall.thisValue, activeServer);
        } finally {
            await Promise.all(disposables.map((disposable) => disposable.dispose()));
        }
    });

    test('Shutdown prevents a pending interpreter lookup and later activation from starting a server', async () => {
        const { watcher, disposables, resource, setInterpreterLookup } = createWatcher();
        const interpreter = createDeferred<PythonEnvironment>();
        const lookupCalled = createDeferred();
        const lookup = sandbox.stub().callsFake(() => {
            lookupCalled.resolve();
            return interpreter.promise;
        });
        const start = sandbox.spy(NoneLSExtensionManager.prototype, 'startLanguageServer');
        setInterpreterLookup(lookup);

        const starting = watcher.startLanguageServer(LanguageServerType.None, resource);
        await Promise.race([lookupCalled.promise, starting]);
        assert.ok(lookupCalled.completed);
        await Promise.all(disposables.map((disposable) => disposable.dispose()));
        disposables.length = 0;
        interpreter.resolve({
            path: '/python/one',
            architecture: Architecture.x64,
            sysPrefix: '/python',
            envType: EnvironmentType.Venv,
        });
        await starting;
        await watcher.activate(resource);

        assert.ok(start.notCalled);
        assert.ok(lookup.calledOnce);
        assert.strictEqual(disposables.length, 0);
    });

    test('Shutdown joins an in-flight replacement without starting another server', async () => {
        const { watcher, disposables, resource, setLanguageServer } = createWatcher();
        const enteredStop = createDeferred();
        const finishStop = createDeferred();
        const start = sandbox.spy(NoneLSExtensionManager.prototype, 'startLanguageServer');
        const stop = sandbox.stub(NoneLSExtensionManager.prototype, 'stopLanguageServer').callsFake(async () => {
            enteredStop.resolve();
            await finishStop.promise;
        });
        const dispose = sandbox.spy(NoneLSExtensionManager.prototype, 'dispose');
        await watcher.startLanguageServer(LanguageServerType.None, resource);
        setLanguageServer(LanguageServerType.Node);
        const refreshing = watcher['refreshLanguageServer'](resource);
        try {
            await Promise.race([enteredStop.promise, refreshing]);
            assert.ok(enteredStop.completed);
            const firstShutdown = disposables[0].dispose();
            const secondShutdown = disposables[0].dispose();
            assert.strictEqual(firstShutdown, secondShutdown);
            assert.ok(stop.calledOnce);
            assert.ok(dispose.notCalled);
            // Does not wait for the refresh, whose stop has not finished.
            await assert.rejects(watcher.get(resource), CancellationError);
            finishStop.resolve();

            await Promise.all([refreshing, firstShutdown, secondShutdown]);
            assert.ok(start.calledOnce);
            assert.ok(stop.calledOnce);
            assert.ok(dispose.calledOnce);
            assert.strictEqual(watcher.languageServerType, LanguageServerType.None);
        } finally {
            finishStop.resolve();
            await refreshing;
            await Promise.all(disposables.map((disposable) => disposable.dispose()));
        }
    });

    test('Shutdown during an interpreter change stop does not start a replacement', async () => {
        const { watcher, disposables, resource, changeInterpreter } = createWatcher();
        const enteredStop = createDeferred();
        const finishStop = createDeferred();
        const stop = sandbox.stub(NoneLSExtensionManager.prototype, 'stopLanguageServer').resolves();
        stop.onFirstCall().callsFake(async () => {
            enteredStop.resolve();
            await finishStop.promise;
        });
        const start = sandbox.spy(NoneLSExtensionManager.prototype, 'startLanguageServer');
        try {
            await watcher.activate(resource);
            changeInterpreter();
            const activating = watcher.activate(resource);
            await Promise.race([enteredStop.promise, activating]);
            assert.ok(enteredStop.completed);

            const shuttingDown = Promise.all(disposables.map((disposable) => disposable.dispose()));
            finishStop.resolve();
            await Promise.all([activating, shuttingDown]);

            sinon.assert.calledOnce(start);
            sinon.assert.calledOnce(stop);
            assert.strictEqual(watcher['activeLanguageServers'].size, 0);
            assert.strictEqual(watcher['workspaceLanguageServers'].size, 0);
        } finally {
            finishStop.resolve();
            await Promise.all(disposables.map((disposable) => disposable.dispose()));
        }
    });

    test('Shutdown stops other servers at once and cancels an activation queued behind a pending stop', async () => {
        const jedi = createJediClients();
        const { watcher, disposables, resource, otherResource, removeFolder, setInterpreterLookup } = createWatcher(
            LanguageServerType.Jedi,
        );
        try {
            await watcher.activate(resource);
            const projectServer = await watcher.get(resource);
            await watcher.activate(otherResource);
            const otherLifetime = watcher['activeLanguageServers'].get(await watcher.get(otherResource));
            const removing = removeFolder(resource);
            await Promise.race([jedi.firstStopEntered.promise, removing]);
            assert.ok(jedi.firstStopEntered.completed);

            // Queued behind the removal, whose stop has not finished.
            const lookup = sandbox.stub().rejects(new Error('Unexpected interpreter lookup'));
            setInterpreterLookup(lookup);
            const activating = watcher.activate(resource);
            let shutDown = false;
            const shuttingDown = Promise.all(disposables.map((disposable) => disposable.dispose())).then(() => {
                shutDown = true;
            });
            // Shutdown does not wait for the queue. It stops the other folder's server right away.
            assert.ok(otherLifetime?.retirement);
            await otherLifetime.retirement;
            sinon.assert.calledOnce(jedi.clients[1].stop);
            assert.deepStrictEqual([...watcher['activeLanguageServers'].keys()], [projectServer]);
            assert.strictEqual(shutDown, false);

            jedi.releaseFirstStop.resolve();
            await Promise.all([removing, activating, shuttingDown]);
            // The queued activation did nothing, not even an interpreter lookup.
            sinon.assert.notCalled(lookup);
            sinon.assert.calledTwice(jedi.factory);
            assert.deepStrictEqual(jedi.live(), []);
            assert.strictEqual(watcher['activeLanguageServers'].size, 0);
            assert.strictEqual(watcher['workspaceLanguageServers'].size, 0);
        } finally {
            jedi.releaseFirstStop.resolve();
            await Promise.all(disposables.map((disposable) => disposable.dispose()));
        }
    });

    test('Replacing Pylance completes while startup is waiting to acquire the client', async () => {
        const acquiring = createDeferred();
        const release = createDeferred();
        const client = createCompanion();
        const extension = {
            packageJSON: { version: '1' },
            exports: { client },
            isActive: false,
            activate: async () => {
                acquiring.resolve();
                await release.promise;
                extension.isActive = true;
                return extension.exports;
            },
        };
        const { watcher, disposables, resource, changeLanguageServer } = createWatcher(
            LanguageServerType.Node,
            (extension as unknown) as Partial<Extension<PylanceApi>>,
        );
        const starting = watcher.startLanguageServer(LanguageServerType.Node, resource);
        try {
            await Promise.race([acquiring.promise, starting]);
            assert.ok(acquiring.completed);
            const oldServer = await watcher.get(resource);
            await changeLanguageServer(LanguageServerType.None);
            assert.ok((await watcher.get(resource)) instanceof NoneLSExtensionManager);
            assert.strictEqual(watcher['activeLanguageServers'].has(oldServer), false);
            assert.strictEqual(release.completed, false);

            release.resolve();
            await starting;
            sinon.assert.notCalled(client.start);
            assert.strictEqual(watcher.languageServerType, LanguageServerType.None);
            await changeLanguageServer(LanguageServerType.Node);
            const activeServer = await watcher.get(resource);
            assert.ok(activeServer instanceof PylanceLSExtensionManager);
            assert.notStrictEqual(activeServer, oldServer);
            assert.deepStrictEqual([...watcher['activeLanguageServers'].keys()], [activeServer]);
            sinon.assert.calledOnce(client.start);
        } finally {
            release.resolve();
            await Promise.all([starting, ...disposables.map((disposable) => disposable.dispose())]);
        }
    });

    for (const type of [LanguageServerType.Jedi, LanguageServerType.Node]) {
        test(`Replacement and shutdown complete while a native ${type} client never finishes starting`, async () => {
            const startEntered = createDeferred();
            const finishStart = createDeferred();
            const client = createNativeClient(async () => {
                startEntered.resolve();
                await finishStart.promise;
            });
            const factory =
                type === LanguageServerType.Jedi
                    ? sandbox.stub(JediLanguageClientFactory.prototype, 'createLanguageClient')
                    : sandbox.stub(NodeLanguageClientFactory.prototype, 'createLanguageClient');
            factory.resolves((client as unknown) as LanguageClient);
            const { watcher, disposables, resource, changeLanguageServer } = createWatcher(type, {
                packageJSON: { version: '1' },
                exports: { client: { isEnabled: () => false, start: async () => {}, stop: async () => {} } },
                isActive: true,
            });
            const startup = watcher.startLanguageServer(type, resource);
            try {
                await Promise.race([startEntered.promise, startup]);
                assert.ok(startEntered.completed);
                const oldServer = await watcher.get(resource);

                await changeLanguageServer(LanguageServerType.None);
                assert.ok((await watcher.get(resource)) instanceof NoneLSExtensionManager);
                assert.strictEqual(watcher['activeLanguageServers'].has(oldServer), false);
                await Promise.all(disposables.map((disposable) => disposable.dispose()));
                assert.strictEqual(watcher['activeLanguageServers'].size, 0);
                assert.strictEqual(finishStart.completed, false);

                // The client that finishes starting after its manager retired is disposed instead of published.
                finishStart.resolve();
                await startup;
                sinon.assert.calledOnce(factory);
                sinon.assert.calledOnce(client.dispose);
                assert.strictEqual(watcher.languageServerType, LanguageServerType.None);
            } finally {
                finishStart.resolve();
                await Promise.all([startup, ...disposables.map((disposable) => disposable.dispose())]);
            }
        });
    }

    for (const switchFirst of [true, false]) {
        const heldUp = switchFirst ? 'a later switch or shutdown' : 'shutdown';
        test(`A Pylance start that never completes does not hold up ${heldUp}`, async () => {
            const startEntered = createDeferred();
            const finishStart = createDeferred();
            const companion = createCompanion();
            companion.start.callsFake(async () => {
                startEntered.resolve();
                await finishStart.promise;
            });
            const { watcher, disposables, resource, changeLanguageServer, hasRestart } = createWatcher(
                LanguageServerType.Node,
                companionExtension(companion),
            );
            const activating = watcher.activate(resource);
            try {
                await Promise.race([startEntered.promise, activating]);
                assert.ok(startEntered.completed);
                const pylanceServer = await watcher.get(resource);

                if (switchFirst) {
                    await changeLanguageServer(LanguageServerType.None);
                    const activeServer = await watcher.get(resource);
                    assert.ok(activeServer instanceof NoneLSExtensionManager);
                    assertActiveServer(watcher, activeServer, LanguageServerType.None, ['None']);
                    assert.strictEqual(watcher['activeLanguageServers'].has(pylanceServer), false);
                    sinon.assert.calledOnce(companion.stop);
                    assert.ok(!hasRestart());
                }

                await Promise.all(disposables.map((disposable) => disposable.dispose()));
                assert.strictEqual(watcher['activeLanguageServers'].size, 0);
                sinon.assert.calledOnce(companion.stop);
                assert.ok(!hasRestart());
                assert.strictEqual(finishStart.completed, false);
            } finally {
                finishStart.resolve();
                await Promise.all([activating, ...disposables.map((disposable) => disposable.dispose())]);
            }
        });
    }

    test('A Pylance install prompt that is never answered does not hold up a later switch', async () => {
        const prompted = createDeferred();
        const answer = createDeferred<string | undefined>();
        const applicationShell = ({
            showWarningMessage: () => {
                prompted.resolve();
                return answer.promise;
            },
        } as unknown) as IApplicationShell;
        const jedi = createJediClients();
        jedi.releaseFirstStop.resolve();
        // Pylance is not installed.
        const { watcher, disposables, resource, changeLanguageServer } = createWatcher(
            LanguageServerType.Jedi,
            undefined,
            { applicationShell },
        );
        try {
            await watcher.activate(resource);
            const switchingToPylance = changeLanguageServer(LanguageServerType.Node);
            await Promise.race([prompted.promise, switchingToPylance]);
            assert.ok(prompted.completed);

            await changeLanguageServer(LanguageServerType.None);
            assert.strictEqual(watcher.languageServerType, LanguageServerType.None);
            assert.ok((await watcher.get(resource)) instanceof NoneLSExtensionManager);
            assert.strictEqual(answer.completed, false);
            assert.deepStrictEqual(jedi.live(), []);

            answer.resolve(undefined);
            await switchingToPylance;
        } finally {
            answer.resolve(undefined);
            await Promise.all(disposables.map((disposable) => disposable.dispose()));
        }
    });

    test('Retiring a manager prevents a pending Restart Language Server command from reviving it', async () => {
        const stopping = createDeferred();
        const release = createDeferred();
        const companion = createCompanion();
        companion.stop.onFirstCall().callsFake(async () => {
            stopping.resolve();
            await release.promise;
        });
        const restartLanguageServer = sandbox.spy(
            (NodeLanguageServerManager.prototype as unknown) as Restartable,
            'restartLanguageServer',
        );
        const { watcher, disposables, resource, changeLanguageServer, restart } = createWatcher(
            LanguageServerType.Node,
            companionExtension(companion),
        );
        try {
            await watcher.startLanguageServer(LanguageServerType.Node, resource);
            const oldServer = await watcher.get(resource);
            restart();
            const restarting = restartLanguageServer.firstCall.returnValue;
            await Promise.race([stopping.promise, restarting]);
            assert.ok(stopping.completed);
            const switchToNone = changeLanguageServer(LanguageServerType.None);
            release.resolve();
            await Promise.all([switchToNone, restarting]);

            sinon.assert.calledOnce(companion.start);
            sinon.assert.calledOnce(companion.stop);
            assert.ok((await watcher.get(resource)) instanceof NoneLSExtensionManager);
            assert.strictEqual(watcher['activeLanguageServers'].has(oldServer), false);
            await changeLanguageServer(LanguageServerType.Node);
            assert.notStrictEqual(await watcher.get(resource), oldServer);
            sinon.assert.calledTwice(companion.start);
        } finally {
            release.resolve();
            await Promise.all(disposables.map((disposable) => disposable.dispose()));
        }
    });

    test('A failed companion stop keeps the manager and its Restart Language Server command working', async () => {
        const failure = new Error('Companion stop failed');
        const companion = createCompanion();
        companion.stop.onFirstCall().rejects(failure);
        const restartLanguageServer = sandbox.spy(
            (NodeLanguageServerManager.prototype as unknown) as Restartable,
            'restartLanguageServer',
        );
        const { watcher, disposables, resource, restart } = createWatcher(
            LanguageServerType.Node,
            companionExtension(companion),
        );
        try {
            await watcher.startLanguageServer(LanguageServerType.Node, resource);
            const manager = await watcher.get(resource);
            await assert.rejects(watcher['refreshLanguageServer'](resource, /* forced */ true), failure);
            assert.strictEqual(await watcher.get(resource), manager);
            assert.deepStrictEqual([...watcher['activeLanguageServers'].keys()], [manager]);
            sinon.assert.calledOnce(companion.start);
            sinon.assert.calledOnce(companion.stop);

            restart();
            await restartLanguageServer.firstCall.returnValue;
            assert.strictEqual(await watcher.get(resource), manager);
            sinon.assert.calledTwice(companion.start);
        } finally {
            await Promise.all(disposables.map((disposable) => disposable.dispose()));
        }
        assert.strictEqual(watcher['activeLanguageServers'].size, 0);
    });

    test('A transition that fails does not block the transitions after it', async () => {
        const failure = new Error('Companion stop failed');
        const companion = createCompanion();
        companion.stop.onFirstCall().rejects(failure);
        const { watcher, disposables, resource, changeLanguageServer } = createWatcher(
            LanguageServerType.Node,
            companionExtension(companion),
        );
        try {
            await watcher.startLanguageServer(LanguageServerType.Node, resource);
            const failing = watcher['refreshLanguageServer'](resource, /* forced */ true);
            const activating = watcher.activate(resource);
            await assert.rejects(failing, failure);
            await activating;
            await changeLanguageServer(LanguageServerType.None);
            const activeServer = await watcher.get(resource);
            assert.ok(activeServer instanceof NoneLSExtensionManager);
            assertActiveServer(watcher, activeServer, LanguageServerType.None, ['None']);
        } finally {
            await Promise.all(disposables.map((disposable) => disposable.dispose()));
        }
    });

    test('Shutdown releases a manager whose stop fails', async () => {
        const companion = createCompanion();
        companion.stop.rejects(new Error('Companion stop failed'));
        const { watcher, disposables, resource, hasRestart } = createWatcher(
            LanguageServerType.Node,
            companionExtension(companion),
        );
        await watcher.activate(resource);
        assert.ok(hasRestart());

        await Promise.all(disposables.map((disposable) => disposable.dispose()));
        sinon.assert.calledOnce(companion.stop);
        assert.strictEqual(watcher['activeLanguageServers'].size, 0);
        assert.ok(!hasRestart());
    });

    // The tests below run lifecycle transitions against the real managers and proxies with a command registry that
    // rejects duplicate ids, so a stale Jedi or Pylance manager shows up as "command already exists".

    test('Lifecycle transitions run one at a time in call order', async () => {
        const companion = createCompanion();
        const jedi = createJediClients();
        const {
            watcher,
            disposables,
            resource,
            otherResource,
            setLanguageServer,
            removeFolder,
            hasRestart,
        } = createWatcher(LanguageServerType.Jedi, companionExtension(companion));
        const created = sandbox.spy(
            (watcher as unknown) as { createLanguageServer(type: LanguageServerType): unknown },
            'createLanguageServer',
        );
        const createdTypes = () => created.getCalls().map((call) => call.args[0]);
        try {
            await watcher.activate(resource);
            setLanguageServer(LanguageServerType.Node);
            const switchingToPylance = watcher['refreshLanguageServer'](resource);
            await Promise.race([jedi.firstStopEntered.promise, switchingToPylance]);
            assert.ok(jedi.firstStopEntered.completed);

            // Queued while the switch to Pylance stops Jedi.
            const activatingOther = watcher.activate(otherResource);
            setLanguageServer(LanguageServerType.None);
            const switchingToNone = watcher['refreshLanguageServer'](resource);
            const removing = removeFolder(resource);
            assert.deepStrictEqual(createdTypes(), [LanguageServerType.Jedi]);
            jedi.releaseFirstStop.resolve();
            await Promise.all([switchingToPylance, activatingOther, switchingToNone, removing]);

            // The other folder used the Pylance manager of the switch before it, and the switch to None replaced it.
            // The folder removal left the None manager alone.
            assert.deepStrictEqual(createdTypes(), [
                LanguageServerType.Jedi,
                LanguageServerType.Node,
                LanguageServerType.None,
            ]);
            const activeServer = created.lastCall.returnValue as ILanguageServerExtensionManager;
            assert.ok(activeServer instanceof NoneLSExtensionManager);
            assertActiveServer(watcher, activeServer, LanguageServerType.None, ['None']);
            assert.strictEqual(await watcher.get(resource), activeServer);
            assert.strictEqual(companion.start.callCount, companion.stop.callCount);
            assert.deepStrictEqual(jedi.live(), []);
            assert.ok(!hasRestart());
        } finally {
            jedi.releaseFirstStop.resolve();
            await Promise.all(disposables.map((disposable) => disposable.dispose()));
        }
    });

    for (const target of [LanguageServerType.Node, LanguageServerType.None]) {
        for (const laterLookups of ['previous', 'changed', 'new'] as const) {
            test(`A switch from Jedi to ${target} that is queued behind an interpreter change activation ends on ${target} (${lookupModels[laterLookups]})`, async () => {
                const companion = createCompanion();
                const jedi = createJediClients();
                const {
                    watcher,
                    disposables,
                    resource,
                    changeInterpreterForActivation,
                    setLanguageServer,
                    hasRestart,
                    restart,
                } = createWatcher(LanguageServerType.Jedi, companionExtension(companion));
                try {
                    await watcher.activate(resource);
                    const jediServer = await watcher.get(resource);

                    // A python.defaultInterpreterPath change activates with the published Jedi type, and the
                    // activation's interpreter change stop starts retiring Jedi.
                    changeInterpreterForActivation(laterLookups);
                    const activating = watcher.activate(undefined);
                    await Promise.race([jedi.firstStopEntered.promise, activating]);
                    assert.ok(jedi.firstStopEntered.completed);

                    // A separate settings change switches python.languageServer while that stop is pending.
                    setLanguageServer(target);
                    const switching = watcher['refreshLanguageServer'](resource);
                    jedi.releaseFirstStop.resolve();
                    await Promise.all([activating, switching]);

                    const activeServer = await watcher.get(resource);
                    assert.strictEqual(watcher['activeLanguageServers'].has(jediServer), false);
                    assert.deepStrictEqual(jedi.live(), []);
                    if (target === LanguageServerType.Node) {
                        assert.ok(activeServer instanceof PylanceLSExtensionManager);
                        assertActiveServer(watcher, activeServer, target, ['Pylance']);
                        sinon.assert.calledOnce(companion.start);
                        assert.strictEqual(restartCommandOwner(restart), serverManager(activeServer));
                    } else {
                        assert.ok(activeServer instanceof NoneLSExtensionManager);
                        assertActiveServer(watcher, activeServer, target, ['None']);
                        sinon.assert.notCalled(companion.start);
                        assert.ok(!hasRestart());
                    }
                } finally {
                    jedi.releaseFirstStop.resolve();
                    await Promise.all(disposables.map((disposable) => disposable.dispose()));
                }
            });
        }

        test(`An activation queued behind a switch from Jedi to ${target} does not recreate Jedi`, async () => {
            const companion = createCompanion();
            const jedi = createJediClients();
            const { watcher, disposables, resource, changeLanguageServer, hasRestart, restart } = createWatcher(
                LanguageServerType.Jedi,
                companionExtension(companion),
            );
            try {
                await watcher.activate(resource);
                const switching = changeLanguageServer(target);
                await Promise.race([jedi.firstStopEntered.promise, switching]);
                assert.ok(jedi.firstStopEntered.completed);

                // An interpreter path change activates the folder while Jedi stops.
                const activating = watcher.activate(undefined);
                jedi.releaseFirstStop.resolve();
                await Promise.all([switching, activating]);

                const activeServer = await watcher.get(resource);
                sinon.assert.calledOnce(jedi.factory);
                assert.deepStrictEqual(jedi.live(), []);
                if (target === LanguageServerType.Node) {
                    assert.ok(activeServer instanceof PylanceLSExtensionManager);
                    assertActiveServer(watcher, activeServer, target, ['Pylance']);
                    sinon.assert.calledOnce(companion.start);
                    assert.strictEqual(restartCommandOwner(restart), serverManager(activeServer));
                } else {
                    assert.ok(activeServer instanceof NoneLSExtensionManager);
                    assertActiveServer(watcher, activeServer, target, ['None']);
                    sinon.assert.notCalled(companion.start);
                    assert.ok(!hasRestart());
                }
            } finally {
                jedi.releaseFirstStop.resolve();
                await Promise.all(disposables.map((disposable) => disposable.dispose()));
            }
        });
    }

    for (const laterLookups of ['previous', 'changed', 'new'] as const) {
        test(`A switch from Pylance to Jedi that is queued behind an interpreter information activation ends on Jedi (${lookupModels[laterLookups]})`, async () => {
            const stopping = createDeferred();
            const release = createDeferred();
            const companion = createCompanion();
            companion.stop.onFirstCall().callsFake(async () => {
                stopping.resolve();
                await release.promise;
            });
            const jedi = createJediClients();
            jedi.releaseFirstStop.resolve();
            const {
                watcher,
                disposables,
                resource,
                changeInterpreterForActivation,
                setLanguageServer,
                restart,
            } = createWatcher(LanguageServerType.Node, companionExtension(companion));
            try {
                await watcher.activate(resource);
                const pylanceServer = await watcher.get(resource);

                // onDidChangeInterpreterInformation activates with the published Pylance type, and the
                // activation's interpreter change stop starts retiring Pylance.
                changeInterpreterForActivation(laterLookups);
                const activating = watcher.activate(resource);
                await Promise.race([stopping.promise, activating]);
                assert.ok(stopping.completed);

                setLanguageServer(LanguageServerType.Jedi);
                const switching = watcher['refreshLanguageServer'](resource);
                release.resolve();
                await Promise.all([activating, switching]);

                const activeServer = await watcher.get(resource);
                assert.ok(activeServer instanceof JediLSExtensionManager);
                assertActiveServer(watcher, activeServer, LanguageServerType.Jedi, [resource.fsPath]);
                assert.strictEqual(watcher['activeLanguageServers'].has(pylanceServer), false);
                // A Pylance client that the activation started has been stopped again.
                assert.strictEqual(companion.start.callCount, companion.stop.callCount);
                assert.strictEqual(jedi.live().length, 1);
                assert.strictEqual(restartCommandOwner(restart), serverManager(activeServer));
            } finally {
                release.resolve();
                await Promise.all(disposables.map((disposable) => disposable.dispose()));
            }
        });
    }

    test('Interpreter change activations queued for a Jedi folder leave one Jedi server', async () => {
        const jedi = createJediClients();
        const { watcher, disposables, resource, changeInterpreterForActivation, restart } = createWatcher(
            LanguageServerType.Jedi,
        );
        try {
            await watcher.activate(resource);
            changeInterpreterForActivation('new');
            const first = watcher.activate(resource);
            await Promise.race([jedi.firstStopEntered.promise, first]);
            assert.ok(jedi.firstStopEntered.completed);

            const second = watcher.activate(resource);
            jedi.releaseFirstStop.resolve();
            await Promise.all([first, second]);

            const activeServer = await watcher.get(resource);
            assertActiveServer(watcher, activeServer, LanguageServerType.Jedi, [resource.fsPath]);
            assert.deepStrictEqual(jedi.live(), [jedi.clients[jedi.clients.length - 1]]);
            assert.strictEqual(restartCommandOwner(restart), serverManager(activeServer));
        } finally {
            jedi.releaseFirstStop.resolve();
            await Promise.all(disposables.map((disposable) => disposable.dispose()));
        }
        assert.deepStrictEqual(jedi.live(), []);
    });

    test('An interpreter path change queued behind a switch from Jedi to Pylance is left to Pylance', async () => {
        const companion = createCompanion();
        const jedi = createJediClients();
        const { watcher, disposables, resource, changeInterpreter, changeLanguageServer } = createWatcher(
            LanguageServerType.Jedi,
            companionExtension(companion),
        );
        try {
            await watcher.activate(resource);
            const switching = changeLanguageServer(LanguageServerType.Node);
            await Promise.race([jedi.firstStopEntered.promise, switching]);
            assert.ok(jedi.firstStopEntered.completed);

            // The interpreter path listener fires while Jedi is still the published type.
            changeInterpreter();
            const reactivating = watcher['onDidChangeInterpreter']({ uri: resource, configTarget: 1 });
            jedi.releaseFirstStop.resolve();
            await Promise.all([switching, reactivating]);

            const activeServer = await watcher.get(resource);
            assert.ok(activeServer instanceof PylanceLSExtensionManager);
            assertActiveServer(watcher, activeServer, LanguageServerType.Node, ['Pylance']);
            sinon.assert.calledOnce(companion.start);
            sinon.assert.notCalled(companion.stop);
            sinon.assert.calledOnce(jedi.factory);
        } finally {
            jedi.releaseFirstStop.resolve();
            await Promise.all(disposables.map((disposable) => disposable.dispose()));
        }
    });

    test('An interpreter path change during a switch from Pylance to Jedi restarts Jedi with the new interpreter', async () => {
        const companion = createCompanion();
        const jedi = createJediClients();
        jedi.releaseFirstStop.resolve();
        const { watcher, disposables, resource, setInterpreterLookup, setLanguageServer } = createWatcher(
            LanguageServerType.Node,
            companionExtension(companion),
        );
        try {
            await watcher.activate(resource);
            const previousInterpreter = watcher['workspaceInterpreters'].get(resource.fsPath);
            assert.ok(previousInterpreter);
            const changedInterpreter = { ...previousInterpreter, path: '/python/changed' };
            // The switch looks up the interpreter before the change, and the lookup completes after it.
            let interpreter = previousInterpreter;
            const lookupEntered = createDeferred();
            const releaseLookup = createDeferred();
            setInterpreterLookup(async () => {
                const result = interpreter;
                lookupEntered.resolve();
                await releaseLookup.promise;
                return result;
            });

            setLanguageServer(LanguageServerType.Jedi);
            const switching = watcher['refreshLanguageServer'](resource);
            await Promise.race([lookupEntered.promise, switching]);
            assert.ok(lookupEntered.completed);

            // The interpreter path listener fires while Pylance is still the published type.
            interpreter = changedInterpreter;
            const reactivating = watcher['onDidChangeInterpreter']({ uri: resource, configTarget: 1 });
            releaseLookup.resolve();
            await Promise.all([switching, reactivating]);

            const activeServer = await watcher.get(resource);
            assert.ok(activeServer instanceof JediLSExtensionManager);
            assertActiveServer(watcher, activeServer, LanguageServerType.Jedi, [resource.fsPath]);
            assert.strictEqual(watcher['workspaceInterpreters'].get(resource.fsPath), changedInterpreter);
            // Only the replacement's client runs, and it uses the changed interpreter.
            assert.deepStrictEqual(jedi.live(), [jedi.clients[jedi.clients.length - 1]]);
            assert.strictEqual(jedi.factory.lastCall.args[1], changedInterpreter);
            assert.strictEqual(companion.start.callCount, companion.stop.callCount);
        } finally {
            await Promise.all(disposables.map((disposable) => disposable.dispose()));
        }
    });

    test('An extension change compares the setting with the active type when its turn comes', async () => {
        const companion = createCompanion();
        const { watcher, disposables, resource, setInterpreterLookup, setLanguageServer } = createWatcher(
            LanguageServerType.Node,
            companionExtension(companion),
        );
        try {
            await watcher.activate(resource);
            const pylanceServer = await watcher.get(resource);
            const interpreter = watcher['workspaceInterpreters'].get(resource.fsPath);
            assert.ok(interpreter);
            const lookupEntered = createDeferred();
            const releaseLookup = createDeferred();
            setInterpreterLookup(async () => {
                lookupEntered.resolve();
                await releaseLookup.promise;
                return interpreter;
            });
            const activating = watcher.activate(resource);
            await Promise.race([lookupEntered.promise, activating]);
            assert.ok(lookupEntered.completed);

            // The extension change is queued while the setting and the active type are both Pylance, and the
            // setting changes before its turn comes.
            const changingExtensions = watcher['extensionsChangeHandler']();
            setLanguageServer(LanguageServerType.None);
            releaseLookup.resolve();
            await Promise.all([activating, changingExtensions]);

            const activeServer = await watcher.get(resource);
            assert.ok(activeServer instanceof NoneLSExtensionManager);
            assertActiveServer(watcher, activeServer, LanguageServerType.None, ['None']);
            assert.strictEqual(watcher['activeLanguageServers'].has(pylanceServer), false);
            sinon.assert.calledOnce(companion.start);
            sinon.assert.calledOnce(companion.stop);
        } finally {
            await Promise.all(disposables.map((disposable) => disposable.dispose()));
        }
    });

    for (const target of [LanguageServerType.Jedi, LanguageServerType.None]) {
        test(`Activating another folder during a switch from Pylance to ${target} waits for the switch`, async () => {
            const stopping = createDeferred();
            const release = createDeferred();
            const companion = createCompanion();
            companion.stop.callsFake(async () => {
                stopping.resolve();
                await release.promise;
            });
            const jedi = createJediClients();
            jedi.releaseFirstStop.resolve();
            const {
                watcher,
                disposables,
                resource,
                otherResource,
                changeLanguageServer,
                hasRestart,
                restart,
            } = createWatcher(LanguageServerType.Node, companionExtension(companion));
            try {
                await watcher.activate(resource);
                const pylanceServer = await watcher.get(resource);
                const switching = changeLanguageServer(target);
                await Promise.race([stopping.promise, switching]);
                assert.ok(stopping.completed);

                // Opening a file from a folder that has not been activated yet.
                const activating = watcher.activate(otherResource);
                release.resolve();
                await Promise.all([switching, activating]);

                sinon.assert.calledOnce(companion.start);
                sinon.assert.calledOnce(companion.stop);
                assert.strictEqual(watcher.languageServerType, target);
                assert.strictEqual(watcher['activeLanguageServers'].has(pylanceServer), false);
                if (target === LanguageServerType.Jedi) {
                    // Each folder gets its own Jedi server.
                    assert.deepStrictEqual(
                        [...watcher['workspaceLanguageServers'].keys()],
                        [resource.fsPath, otherResource.fsPath],
                    );
                    const servers = [...watcher['activeLanguageServers'].keys()];
                    assert.strictEqual(servers.length, 2);
                    assert.ok(servers.every((server) => server instanceof JediLSExtensionManager));
                    assert.strictEqual(await watcher.get(otherResource), servers[1]);
                    sinon.assert.calledTwice(jedi.factory);
                    assert.strictEqual(jedi.live().length, 2);
                    assert.strictEqual(restartCommandOwner(restart), serverManager(servers[1]));
                } else {
                    const activeServer = await watcher.get(resource);
                    assert.ok(activeServer instanceof NoneLSExtensionManager);
                    assertActiveServer(watcher, activeServer, target, ['None']);
                    sinon.assert.notCalled(jedi.factory);
                    assert.ok(!hasRestart());
                }
            } finally {
                release.resolve();
                await Promise.all(disposables.map((disposable) => disposable.dispose()));
            }
            sinon.assert.calledOnce(companion.stop);
        });

        test(`An interpreter information activation queued behind a switch from Pylance to ${target} does not recreate Pylance`, async () => {
            const stopping = createDeferred();
            const release = createDeferred();
            const companion = createCompanion();
            companion.stop.callsFake(async () => {
                stopping.resolve();
                await release.promise;
            });
            const jedi = createJediClients();
            jedi.releaseFirstStop.resolve();
            const { watcher, disposables, resource, changeLanguageServer, hasRestart, restart } = createWatcher(
                LanguageServerType.Node,
                companionExtension(companion),
            );
            try {
                await watcher.activate(resource);
                const pylanceServer = await watcher.get(resource);
                const switching = changeLanguageServer(target);
                await Promise.race([stopping.promise, switching]);
                assert.ok(stopping.completed);

                // onDidChangeInterpreterInformation activates the folder while Pylance stops.
                const activating = watcher.activate(resource);
                release.resolve();
                await Promise.all([switching, activating]);

                const activeServer = await watcher.get(resource);
                assert.strictEqual(watcher['activeLanguageServers'].has(pylanceServer), false);
                sinon.assert.calledOnce(companion.start);
                sinon.assert.calledOnce(companion.stop);
                if (target === LanguageServerType.Jedi) {
                    // The activation replaces the folder's Jedi server instead of adding a second one.
                    assert.ok(activeServer instanceof JediLSExtensionManager);
                    assertActiveServer(watcher, activeServer, target, [resource.fsPath]);
                    assert.strictEqual(jedi.live().length, 1);
                    assert.strictEqual(restartCommandOwner(restart), serverManager(activeServer));
                } else {
                    assert.ok(activeServer instanceof NoneLSExtensionManager);
                    assertActiveServer(watcher, activeServer, target, ['None']);
                    sinon.assert.notCalled(jedi.factory);
                    assert.ok(!hasRestart());
                }
            } finally {
                release.resolve();
                await Promise.all(disposables.map((disposable) => disposable.dispose()));
            }
            sinon.assert.calledOnce(companion.stop);
        });
    }

    for (const target of [LanguageServerType.Node, LanguageServerType.None]) {
        test(`Switching a multi-root workspace from Jedi to ${target} stops the Jedi server of every folder`, async () => {
            const companion = createCompanion();
            const jedi = createJediClients();
            jedi.releaseFirstStop.resolve();
            const {
                watcher,
                disposables,
                resource,
                otherResource,
                changeLanguageServerSetting,
                hasRestart,
                restart,
            } = createWatcher(LanguageServerType.Jedi, companionExtension(companion), { multiRoot: true });
            try {
                await watcher.activate(resource);
                await watcher.activate(otherResource);
                assert.strictEqual(jedi.live().length, 2);

                await changeLanguageServerSetting(target);

                assert.deepStrictEqual(jedi.live(), []);
                const [activeServer] = watcher['activeLanguageServers'].keys();
                if (target === LanguageServerType.Node) {
                    assert.ok(activeServer instanceof PylanceLSExtensionManager);
                    assertActiveServer(watcher, activeServer, target, ['Pylance']);
                    sinon.assert.calledOnce(companion.start);
                    assert.strictEqual(restartCommandOwner(restart), serverManager(activeServer));
                } else {
                    assert.ok(activeServer instanceof NoneLSExtensionManager);
                    assertActiveServer(watcher, activeServer, target, ['None']);
                    assert.ok(!hasRestart());
                }
            } finally {
                await Promise.all(disposables.map((disposable) => disposable.dispose()));
            }
        });

        test(`Switching a multi-root workspace from ${target} to Jedi starts a Jedi server for every folder`, async () => {
            const companion = createCompanion();
            const jedi = createJediClients();
            jedi.releaseFirstStop.resolve();
            const {
                watcher,
                disposables,
                resource,
                otherResource,
                changeLanguageServerSetting,
                restart,
            } = createWatcher(target, companionExtension(companion), { multiRoot: true });
            try {
                await watcher.activate(resource);
                await watcher.activate(otherResource);

                await changeLanguageServerSetting(LanguageServerType.Jedi);

                assert.strictEqual(watcher.languageServerType, LanguageServerType.Jedi);
                assert.deepStrictEqual(
                    [...watcher['workspaceLanguageServers'].keys()],
                    [resource.fsPath, otherResource.fsPath],
                );
                const servers = [...watcher['activeLanguageServers'].keys()];
                assert.strictEqual(servers.length, 2);
                assert.ok(servers.every((server) => server instanceof JediLSExtensionManager));
                assert.strictEqual(jedi.live().length, 2);
                assert.strictEqual(companion.start.callCount, companion.stop.callCount);
                assert.strictEqual(restartCommandOwner(restart), serverManager(servers[1]));
            } finally {
                await Promise.all(disposables.map((disposable) => disposable.dispose()));
            }
        });
    }

    test('A forced refresh of a multi-root workspace restarts the shared Pylance server once', async () => {
        const companion = createCompanion();
        const {
            watcher,
            disposables,
            resource,
            otherResource,
            changePylanceLspClientSetting,
            restart,
        } = createWatcher(LanguageServerType.Node, companionExtension(companion), { multiRoot: true });
        try {
            await watcher.activate(resource);
            await watcher.activate(otherResource);
            const [original] = watcher['activeLanguageServers'].keys();

            await changePylanceLspClientSetting();

            const [activeServer] = watcher['activeLanguageServers'].keys();
            assert.ok(activeServer instanceof PylanceLSExtensionManager);
            assert.notStrictEqual(activeServer, original);
            assertActiveServer(watcher, activeServer, LanguageServerType.Node, ['Pylance']);
            sinon.assert.calledTwice(companion.start);
            sinon.assert.calledOnce(companion.stop);
            assert.strictEqual(restartCommandOwner(restart), serverManager(activeServer));
        } finally {
            await Promise.all(disposables.map((disposable) => disposable.dispose()));
        }
    });

    test('Switching a multi-root workspace from None to Jedi keeps the None server of a Python 2 folder', async () => {
        const jedi = createJediClients();
        jedi.releaseFirstStop.resolve();
        const {
            watcher,
            disposables,
            resource,
            otherResource,
            setInterpreterLookup,
            changeLanguageServerSetting,
        } = createWatcher(LanguageServerType.None, undefined, { multiRoot: true });
        const python2 = {
            path: '/python/two',
            architecture: Architecture.x64,
            sysPrefix: '/python2',
            envType: EnvironmentType.Venv,
            version: { raw: '2.7.18', major: 2, minor: 7, patch: 18, build: [], prerelease: [] },
        };
        const python3 = { ...python2, path: '/python/three', version: { ...python2.version, raw: '3.11.0', major: 3 } };
        setInterpreterLookup(async (lookupResource) =>
            lookupResource?.fsPath === resource.fsPath ? python2 : python3,
        );
        try {
            await watcher.activate(resource);
            await watcher.activate(otherResource);

            await changeLanguageServerSetting(LanguageServerType.Jedi);

            assert.strictEqual(watcher.languageServerType, LanguageServerType.Jedi);
            const noneServer = watcher['workspaceLanguageServers'].get('None');
            const jediServer = watcher['workspaceLanguageServers'].get(otherResource.fsPath);
            assert.ok(noneServer instanceof NoneLSExtensionManager);
            assert.ok(jediServer instanceof JediLSExtensionManager);
            const activeServers = watcher['activeLanguageServers'];
            assert.strictEqual(activeServers.size, 2);
            assert.ok(activeServers.has(noneServer) && activeServers.has(jediServer));
            assert.strictEqual(jedi.live().length, 1);
        } finally {
            await Promise.all(disposables.map((disposable) => disposable.dispose()));
        }
    });

    test('get() during a switch from Jedi to Pylance returns the Pylance manager instead of recreating Jedi', async () => {
        const companion = createCompanion();
        const jedi = createJediClients();
        jedi.releaseFirstStop.resolve();
        const lookupEntered = createDeferred();
        const releaseLookup = createDeferred();
        const { watcher, disposables, resource, setInterpreterLookup, setLanguageServer, restart } = createWatcher(
            LanguageServerType.Jedi,
            companionExtension(companion),
        );
        try {
            await watcher.activate(resource);
            const jediServer = await watcher.get(resource);

            // Hold the switch after it retired Jedi and before it creates the Pylance manager.
            const interpreter = watcher['workspaceInterpreters'].get(resource.fsPath);
            assert.ok(interpreter);
            setInterpreterLookup(async () => {
                lookupEntered.resolve();
                await releaseLookup.promise;
                return interpreter;
            });
            setLanguageServer(LanguageServerType.Node);
            const switching = watcher['refreshLanguageServer'](resource);
            await Promise.race([lookupEntered.promise, switching]);
            assert.ok(lookupEntered.completed);
            assert.strictEqual(watcher['activeLanguageServers'].has(jediServer), false);

            const getting = watcher.get(resource);
            releaseLookup.resolve();
            const [, languageServer] = await Promise.all([switching, getting]);

            assert.ok(languageServer instanceof PylanceLSExtensionManager);
            assertActiveServer(watcher, languageServer, LanguageServerType.Node, ['Pylance']);
            sinon.assert.calledOnce(jedi.factory);
            sinon.assert.calledOnce(companion.start);
            assert.strictEqual(restartCommandOwner(restart), serverManager(languageServer));
        } finally {
            releaseLookup.resolve();
            await Promise.all(disposables.map((disposable) => disposable.dispose()));
        }
    });

    test('Removing a Jedi folder while its server starts disposes the client once its start completes', async () => {
        const startEntered = createDeferred();
        const finishStart = createDeferred();
        const client = createNativeClient(async () => {
            startEntered.resolve();
            await finishStart.promise;
        });
        sandbox
            .stub(JediLanguageClientFactory.prototype, 'createLanguageClient')
            .resolves((client as unknown) as LanguageClient);
        const { watcher, disposables, resource, removeFolder, hasRestart } = createWatcher(LanguageServerType.Jedi);
        const activating = watcher.activate(resource);
        try {
            await Promise.race([startEntered.promise, activating]);
            assert.ok(startEntered.completed);

            await removeFolder(resource);
            assert.strictEqual(watcher['activeLanguageServers'].size, 0);
            assert.strictEqual(watcher['workspaceLanguageServers'].size, 0);
            assert.ok(!hasRestart());
            assert.strictEqual(finishStart.completed, false);

            finishStart.resolve();
            await activating;
            sinon.assert.notCalled(client.stop);
            sinon.assert.calledOnce(client.dispose);
        } finally {
            finishStart.resolve();
            await Promise.all([activating, ...disposables.map((disposable) => disposable.dispose())]);
        }
    });

    test('Activating a Jedi folder again replaces its server instead of leaving the old one running', async () => {
        const jedi = createJediClients();
        jedi.releaseFirstStop.resolve();
        const { watcher, disposables, resource, restart } = createWatcher(LanguageServerType.Jedi);
        try {
            await watcher.activate(resource);
            const oldServer = await watcher.get(resource);
            // The interpreter is unchanged, so no interpreter change stop retires the old server.
            await watcher.activate(resource);

            const activeServer = await watcher.get(resource);
            assert.notStrictEqual(activeServer, oldServer);
            assertActiveServer(watcher, activeServer, LanguageServerType.Jedi, [resource.fsPath]);
            sinon.assert.calledTwice(jedi.factory);
            assert.deepStrictEqual(jedi.live(), [jedi.clients[1]]);
            assert.strictEqual(restartCommandOwner(restart), serverManager(activeServer));
        } finally {
            await Promise.all(disposables.map((disposable) => disposable.dispose()));
        }
        assert.deepStrictEqual(jedi.live(), []);
    });

    test('Shutdown while activating a Jedi folder again does not start a replacement', async () => {
        const jedi = createJediClients();
        const { watcher, disposables, resource } = createWatcher(LanguageServerType.Jedi);
        try {
            await watcher.activate(resource);
            // The activation replaces the folder's server and waits for its stop.
            const activating = watcher.activate(resource);
            await Promise.race([jedi.firstStopEntered.promise, activating]);
            assert.ok(jedi.firstStopEntered.completed);

            const shuttingDown = Promise.all(disposables.map((disposable) => disposable.dispose()));
            jedi.releaseFirstStop.resolve();
            await Promise.all([activating, shuttingDown]);

            sinon.assert.calledOnce(jedi.factory);
            assert.deepStrictEqual(jedi.live(), []);
            assert.strictEqual(watcher['activeLanguageServers'].size, 0);
            assert.strictEqual(watcher['workspaceLanguageServers'].size, 0);
        } finally {
            jedi.releaseFirstStop.resolve();
            await Promise.all(disposables.map((disposable) => disposable.dispose()));
        }
    });

    test('get() during a Jedi activation returns the new server instead of replacing it', async () => {
        const jedi = createJediClients();
        jedi.releaseFirstStop.resolve();
        const lookupEntered = createDeferred();
        const releaseLookup = createDeferred();
        const interpreter: PythonEnvironment = {
            path: '/python/one',
            architecture: Architecture.x64,
            sysPrefix: '/python',
            envType: EnvironmentType.Venv,
            version: { raw: '3.11.0', major: 3, minor: 11, patch: 0, build: [], prerelease: [] },
        };
        const { watcher, disposables, resource, setInterpreterLookup } = createWatcher(LanguageServerType.Jedi);
        const created = sandbox.spy(
            (watcher as unknown) as { createLanguageServer(type: LanguageServerType): unknown },
            'createLanguageServer',
        );
        setInterpreterLookup(async () => {
            lookupEntered.resolve();
            await releaseLookup.promise;
            return interpreter;
        });
        try {
            const activating = watcher.activate(resource);
            await Promise.race([lookupEntered.promise, activating]);
            assert.ok(lookupEntered.completed);

            const getting = watcher.get(resource);
            releaseLookup.resolve();
            const [, languageServer] = await Promise.all([activating, getting]);

            sinon.assert.calledOnce(created);
            assert.strictEqual(languageServer, created.firstCall.returnValue);
            assertActiveServer(watcher, languageServer, LanguageServerType.Jedi, [resource.fsPath]);
            sinon.assert.calledOnce(jedi.factory);
            assert.deepStrictEqual(jedi.live(), [jedi.clients[0]]);
        } finally {
            releaseLookup.resolve();
            await Promise.all(disposables.map((disposable) => disposable.dispose()));
        }
    });
});

suite('Language server watcher', () => {
    let watcher: LanguageServerWatcher;
    let disposables: IDisposable[];
    const sandbox = sinon.createSandbox();

    setup(() => {
        disposables = [];
        watcher = new LanguageServerWatcher(
            {} as IServiceContainer,
            {} as ILanguageServerOutputChannel,
            {
                getSettings: () => ({ languageServer: LanguageServerType.None }),
            } as IConfigurationService,
            {} as IExperimentService,
            ({
                getActiveWorkspaceUri: () => undefined,
            } as unknown) as IInterpreterHelper,
            ({
                onDidChange: () => {
                    /* do nothing */
                },
            } as unknown) as IInterpreterPathService,
            ({
                getActiveInterpreter: () => 'python',
                onDidChangeInterpreterInformation: () => {
                    /* do nothing */
                },
            } as unknown) as IInterpreterService,
            {} as IEnvironmentVariablesProvider,
            ({
                getWorkspaceFolder: (uri: Uri) => ({ uri }),
                onDidChangeConfiguration: () => {
                    /* do nothing */
                },
                onDidChangeWorkspaceFolders: () => {
                    /* do nothing */
                },
            } as unknown) as IWorkspaceService,
            ({
                registerCommand: () => {
                    /* do nothing */
                },
            } as unknown) as ICommandManager,
            {} as IFileSystem,
            ({
                getExtension: () => undefined,
                onDidChange: () => {
                    /* do nothing */
                },
            } as unknown) as IExtensions,
            {} as IApplicationShell,
            disposables,
        );

        watcher.register();
    });

    teardown(() => {
        sandbox.restore();
    });

    test('The constructor should add a listener to onDidChange to the list of disposables if it is a trusted workspace', () => {
        watcher = new LanguageServerWatcher(
            {} as IServiceContainer,
            {} as ILanguageServerOutputChannel,
            {
                getSettings: () => ({ languageServer: LanguageServerType.None }),
            } as IConfigurationService,
            {} as IExperimentService,
            {} as IInterpreterHelper,
            ({
                onDidChange: () => {
                    /* do nothing */
                },
            } as unknown) as IInterpreterPathService,
            ({
                onDidChangeInterpreterInformation: () => {
                    /* do nothing */
                },
            } as unknown) as IInterpreterService,
            {} as IEnvironmentVariablesProvider,
            ({
                isTrusted: true,
                getWorkspaceFolder: (uri: Uri) => ({ uri }),
                onDidChangeConfiguration: () => {
                    /* do nothing */
                },
                onDidChangeWorkspaceFolders: () => {
                    /* do nothing */
                },
            } as unknown) as IWorkspaceService,
            {} as ICommandManager,
            {} as IFileSystem,
            ({
                getExtension: () => undefined,
                onDidChange: () => {
                    /* do nothing */
                },
            } as unknown) as IExtensions,
            {} as IApplicationShell,
            disposables,
        );
        watcher.register();
        assert.strictEqual(disposables.length, 13);
    });

    test('The constructor should not add a listener to onDidChange to the list of disposables if it is not a trusted workspace', () => {
        watcher = new LanguageServerWatcher(
            {} as IServiceContainer,
            {} as ILanguageServerOutputChannel,
            {
                getSettings: () => ({ languageServer: LanguageServerType.None }),
            } as IConfigurationService,
            {} as IExperimentService,
            {} as IInterpreterHelper,
            ({
                onDidChange: () => {
                    /* do nothing */
                },
            } as unknown) as IInterpreterPathService,
            ({
                onDidChangeInterpreterInformation: () => {
                    /* do nothing */
                },
            } as unknown) as IInterpreterService,
            {} as IEnvironmentVariablesProvider,
            ({
                isTrusted: false,
                getWorkspaceFolder: (uri: Uri) => ({ uri }),
                onDidChangeConfiguration: () => {
                    /* do nothing */
                },
                onDidChangeWorkspaceFolders: () => {
                    /* do nothing */
                },
            } as unknown) as IWorkspaceService,
            {} as ICommandManager,
            {} as IFileSystem,
            ({
                getExtension: () => undefined,
                onDidChange: () => {
                    /* do nothing */
                },
            } as unknown) as IExtensions,
            {} as IApplicationShell,
            disposables,
        );
        watcher.register();
        assert.strictEqual(disposables.length, 12);
    });

    test(`When starting the language server, the language server extension manager should not be undefined`, async () => {
        // First start
        await watcher.startLanguageServer(LanguageServerType.None);
        // get should return the None LS (the noop LS).
        // This LS is returned by the None LS manager in get().
        const languageServer = await watcher.get();

        assert.notStrictEqual(languageServer, undefined);
    });

    test(`If the interpreter changed, the existing language server should be stopped if there is one`, async () => {
        const getActiveInterpreterStub = sandbox.stub();
        getActiveInterpreterStub.onFirstCall().returns('python');
        getActiveInterpreterStub.onSecondCall().returns('other/python');

        const interpreterService = ({
            getActiveInterpreter: getActiveInterpreterStub,
            onDidChangeInterpreterInformation: () => {
                /* do nothing */
            },
        } as unknown) as IInterpreterService;

        watcher = new LanguageServerWatcher(
            ({
                get: () => {
                    /* do nothing */
                },
            } as unknown) as IServiceContainer,
            {} as ILanguageServerOutputChannel,
            {
                getSettings: () => ({ languageServer: LanguageServerType.None }),
            } as IConfigurationService,
            {} as IExperimentService,
            ({
                getActiveWorkspaceUri: () => undefined,
            } as unknown) as IInterpreterHelper,
            ({
                onDidChange: () => {
                    /* do nothing */
                },
            } as unknown) as IInterpreterPathService,
            interpreterService,
            ({
                onDidEnvironmentVariablesChange: () => {
                    /* do nothing */
                },
            } as unknown) as IEnvironmentVariablesProvider,
            ({
                isTrusted: true,
                getWorkspaceFolder: (uri: Uri) => ({ uri }),
                onDidChangeConfiguration: () => {
                    /* do nothing */
                },
                onDidChangeWorkspaceFolders: () => {
                    /* do nothing */
                },
            } as unknown) as IWorkspaceService,
            ({
                registerCommand: () => {
                    /* do nothing */
                },
            } as unknown) as ICommandManager,
            {} as IFileSystem,
            ({
                getExtension: () => undefined,
                onDidChange: () => {
                    /* do nothing */
                },
            } as unknown) as IExtensions,
            {} as IApplicationShell,
            disposables,
        );
        watcher.register();

        // First start, get the reference to the extension manager.
        await watcher.startLanguageServer(LanguageServerType.None);

        // For None case the object implements both ILanguageServer and ILanguageServerManager.
        const extensionManager = (await watcher.get()) as ILanguageServerExtensionManager;
        const stopLanguageServerSpy = sandbox.spy(extensionManager, 'stopLanguageServer');

        // Second start, check if the first server manager was stopped and disposed of.
        await watcher.startLanguageServer(LanguageServerType.None);

        assert.ok(stopLanguageServerSpy.calledOnce);
    });

    test(`When starting the language server, if the language server can be started, it should call startLanguageServer on the language server extension manager`, async () => {
        const startLanguageServerStub = sandbox.stub(NoneLSExtensionManager.prototype, 'startLanguageServer');
        startLanguageServerStub.returns(Promise.resolve());

        await watcher.startLanguageServer(LanguageServerType.None);

        assert.ok(startLanguageServerStub.calledOnce);
    });

    test(`When starting the language server, if the language server can be started, there should be logs written in the output channel`, async () => {
        let output = '';
        sandbox.stub(Logging, 'traceLog').callsFake((...args: unknown[]) => {
            output = output.concat(...(args as string[]));
        });

        watcher = new LanguageServerWatcher(
            {} as IServiceContainer,
            {} as ILanguageServerOutputChannel,
            {
                getSettings: () => ({ languageServer: LanguageServerType.None }),
            } as IConfigurationService,
            {} as IExperimentService,
            ({
                getActiveWorkspaceUri: () => ({ folderUri: Uri.parse('workspace') }),
            } as unknown) as IInterpreterHelper,
            ({
                onDidChange: () => {
                    /* do nothing */
                },
            } as unknown) as IInterpreterPathService,
            ({
                getActiveInterpreter: () => 'python',
                onDidChangeInterpreterInformation: () => {
                    /* do nothing */
                },
            } as unknown) as IInterpreterService,
            {} as IEnvironmentVariablesProvider,
            ({
                getWorkspaceFolder: (uri: Uri) => ({ uri }),
                onDidChangeConfiguration: () => {
                    /* do nothing */
                },
                onDidChangeWorkspaceFolders: () => {
                    /* do nothing */
                },
            } as unknown) as IWorkspaceService,
            ({
                registerCommand: () => {
                    /* do nothing */
                },
            } as unknown) as ICommandManager,
            {} as IFileSystem,
            ({
                getExtension: () => undefined,
                onDidChange: () => {
                    /* do nothing */
                },
            } as unknown) as IExtensions,
            {} as IApplicationShell,
            disposables,
        );
        watcher.register();

        await watcher.startLanguageServer(LanguageServerType.None);

        assert.strictEqual(output, LanguageService.startingNone);
    });

    test(`When starting the language server, if the language server can be started, this.languageServerType should reflect the new language server type`, async () => {
        await watcher.startLanguageServer(LanguageServerType.None);

        assert.deepStrictEqual(watcher.languageServerType, LanguageServerType.None);
    });

    test(`When starting the language server, if the language server cannot be started, it should call languageServerNotAvailable`, async () => {
        const canStartLanguageServerStub = sandbox.stub(NoneLSExtensionManager.prototype, 'canStartLanguageServer');
        canStartLanguageServerStub.returns(false);
        const languageServerNotAvailableStub = sandbox.stub(
            NoneLSExtensionManager.prototype,
            'languageServerNotAvailable',
        );
        languageServerNotAvailableStub.returns(Promise.resolve());

        await watcher.startLanguageServer(LanguageServerType.None);

        assert.ok(canStartLanguageServerStub.calledOnce);
        assert.ok(languageServerNotAvailableStub.calledOnce);
    });

    test('When the config settings change, but the python.languageServer setting is not affected, the watcher should not restart the language server', async () => {
        let onDidChangeConfigListener: (event: ConfigurationChangeEvent) => Promise<void> = () => Promise.resolve();

        const workspaceService = ({
            getWorkspaceFolder: (uri: Uri) => ({ uri }),
            onDidChangeConfiguration: (listener: (event: ConfigurationChangeEvent) => Promise<void>) => {
                onDidChangeConfigListener = listener;
            },
            onDidChangeWorkspaceFolders: () => {
                /* do nothing */
            },
        } as unknown) as IWorkspaceService;

        watcher = new LanguageServerWatcher(
            {} as IServiceContainer,
            {} as ILanguageServerOutputChannel,
            {
                getSettings: () => ({ languageServer: LanguageServerType.None }),
            } as IConfigurationService,
            {} as IExperimentService,
            ({
                getActiveWorkspaceUri: () => undefined,
            } as unknown) as IInterpreterHelper,
            ({
                onDidChange: () => {
                    /* do nothing */
                },
            } as unknown) as IInterpreterPathService,
            ({
                getActiveInterpreter: () => 'python',
                onDidChangeInterpreterInformation: () => {
                    /* do nothing */
                },
            } as unknown) as IInterpreterService,
            {} as IEnvironmentVariablesProvider,
            workspaceService,
            ({
                registerCommand: () => {
                    /* do nothing */
                },
            } as unknown) as ICommandManager,
            {} as IFileSystem,
            ({
                getExtension: () => undefined,
                onDidChange: () => {
                    /* do nothing */
                },
            } as unknown) as IExtensions,
            {} as IApplicationShell,
            disposables,
        );
        watcher.register();
        const startLanguageServerSpy = sandbox.spy((watcher as unknown) as StartAndGet, 'startAndGetLanguageServer');

        await watcher.startLanguageServer(LanguageServerType.None);

        await onDidChangeConfigListener({ affectsConfiguration: () => false });
        await watcher['transitions'];

        // Check that a language server was only started once: When we called startLanguageServer above.
        assert.ok(startLanguageServerSpy.calledOnce);
    });

    test('When the config settings change, and the python.languageServer setting is affected, the watcher should restart the language server', async () => {
        let onDidChangeConfigListener: (event: ConfigurationChangeEvent) => Promise<void> = () => Promise.resolve();

        const workspaceService = ({
            getWorkspaceFolder: (uri: Uri) => ({ uri }),
            onDidChangeConfiguration: (listener: (event: ConfigurationChangeEvent) => Promise<void>) => {
                onDidChangeConfigListener = listener;
            },
            onDidChangeWorkspaceFolders: () => {
                /* do nothing */
            },
            workspaceFolders: [{ uri: Uri.parse('workspace') }],
        } as unknown) as IWorkspaceService;

        const getSettingsStub = sandbox.stub();
        getSettingsStub.onFirstCall().returns({ languageServer: LanguageServerType.None });
        getSettingsStub.onSecondCall().returns({ languageServer: LanguageServerType.Node });

        const configService = ({
            getSettings: getSettingsStub,
        } as unknown) as IConfigurationService;

        watcher = new LanguageServerWatcher(
            {} as IServiceContainer,
            {} as ILanguageServerOutputChannel,
            configService,
            {} as IExperimentService,
            ({
                getActiveWorkspaceUri: () => undefined,
            } as unknown) as IInterpreterHelper,
            ({
                onDidChange: () => {
                    /* do nothing */
                },
            } as unknown) as IInterpreterPathService,
            ({
                getActiveInterpreter: () => 'python',
                onDidChangeInterpreterInformation: () => {
                    /* do nothing */
                },
            } as unknown) as IInterpreterService,
            {} as IEnvironmentVariablesProvider,
            workspaceService,
            ({
                registerCommand: () => {
                    /* do nothing */
                },
            } as unknown) as ICommandManager,
            {} as IFileSystem,
            ({
                getExtension: () => undefined,
                onDidChange: () => {
                    /* do nothing */
                },
            } as unknown) as IExtensions,
            {} as IApplicationShell,
            disposables,
        );
        watcher.register();

        // Use a fake here so we don't actually start up language servers.
        const startLanguageServerFake = sandbox.fake.resolves(undefined);
        sandbox.replace((watcher as unknown) as StartAndGet, 'startAndGetLanguageServer', startLanguageServerFake);
        await watcher.startLanguageServer(LanguageServerType.None);

        await onDidChangeConfigListener({ affectsConfiguration: () => true });
        // The listener does not wait for the refresh, which is the last queued lifecycle transition.
        await watcher['transitions'];

        // Check that a language server was started twice: When we called startLanguageServer above, and implicitly because of the event.
        assert.ok(startLanguageServerFake.calledTwice);
    });

    test('When starting a language server with a Python 2.7 interpreter and the python.languageServer setting is Jedi, do not instantiate a language server', async () => {
        const startLanguageServerStub = sandbox.stub(NoneLSExtensionManager.prototype, 'startLanguageServer');
        startLanguageServerStub.returns(Promise.resolve());

        watcher = new LanguageServerWatcher(
            {} as IServiceContainer,
            {} as ILanguageServerOutputChannel,
            {
                getSettings: () => ({ languageServer: LanguageServerType.Jedi }),
            } as IConfigurationService,
            {} as IExperimentService,
            ({
                getActiveWorkspaceUri: () => undefined,
            } as unknown) as IInterpreterHelper,
            ({
                onDidChange: () => {
                    /* do nothing */
                },
            } as unknown) as IInterpreterPathService,
            ({
                getActiveInterpreter: () => ({ version: { major: 2, minor: 7 } }),
                onDidChangeInterpreterInformation: () => {
                    /* do nothing */
                },
            } as unknown) as IInterpreterService,
            {} as IEnvironmentVariablesProvider,
            ({
                getWorkspaceFolder: (uri: Uri) => ({ uri }),
                onDidChangeConfiguration: () => {
                    /* do nothing */
                },
                onDidChangeWorkspaceFolders: () => {
                    /* do nothing */
                },
            } as unknown) as IWorkspaceService,
            ({
                registerCommand: () => {
                    /* do nothing */
                },
            } as unknown) as ICommandManager,
            {} as IFileSystem,
            ({
                getExtension: () => undefined,
                onDidChange: () => {
                    /* do nothing */
                },
            } as unknown) as IExtensions,
            {} as IApplicationShell,
            disposables,
        );
        watcher.register();
        await watcher.startLanguageServer(LanguageServerType.Jedi);

        assert.ok(startLanguageServerStub.calledOnce);
    });

    test('When starting a language server with a Python 2.7 interpreter and the python.languageServer setting is default, use Pylance', async () => {
        const startLanguageServerStub = sandbox.stub(PylanceLSExtensionManager.prototype, 'startLanguageServer');
        startLanguageServerStub.returns(Promise.resolve());

        sandbox.stub(PylanceLSExtensionManager.prototype, 'canStartLanguageServer').returns(true);

        watcher = new LanguageServerWatcher(
            {} as IServiceContainer,
            {} as ILanguageServerOutputChannel,
            {
                getSettings: () => ({
                    languageServer: LanguageServerType.Jedi,
                    languageServerIsDefault: true,
                }),
            } as IConfigurationService,
            {} as IExperimentService,
            ({
                getActiveWorkspaceUri: () => undefined,
            } as unknown) as IInterpreterHelper,
            ({
                onDidChange: () => {
                    /* do nothing */
                },
            } as unknown) as IInterpreterPathService,
            ({
                getActiveInterpreter: () => ({ version: { major: 2, minor: 7 } }),
                onDidChangeInterpreterInformation: () => {
                    /* do nothing */
                },
            } as unknown) as IInterpreterService,
            {} as IEnvironmentVariablesProvider,
            ({
                getWorkspaceFolder: (uri: Uri) => ({ uri }),
                onDidChangeConfiguration: () => {
                    /* do nothing */
                },
                onDidChangeWorkspaceFolders: () => {
                    /* do nothing */
                },
            } as unknown) as IWorkspaceService,
            ({
                registerCommand: () => {
                    /* do nothing */
                },
            } as unknown) as ICommandManager,
            {} as IFileSystem,
            ({
                getExtension: () => undefined,
                onDidChange: () => {
                    /* do nothing */
                },
            } as unknown) as IExtensions,
            ({
                showWarningMessage: () => Promise.resolve(undefined),
            } as unknown) as IApplicationShell,
            disposables,
        );
        watcher.register();

        await watcher.startLanguageServer(LanguageServerType.Node);

        assert.ok(startLanguageServerStub.calledOnce);
    });

    test('When starting a language server in an untrusted workspace with Jedi, do not instantiate a language server', async () => {
        const startLanguageServerStub = sandbox.stub(NoneLSExtensionManager.prototype, 'startLanguageServer');
        startLanguageServerStub.returns(Promise.resolve());

        watcher = new LanguageServerWatcher(
            {} as IServiceContainer,
            {} as ILanguageServerOutputChannel,
            {
                getSettings: () => ({ languageServer: LanguageServerType.Jedi }),
            } as IConfigurationService,
            {} as IExperimentService,
            ({
                getActiveWorkspaceUri: () => undefined,
            } as unknown) as IInterpreterHelper,
            ({
                onDidChange: () => {
                    /* do nothing */
                },
            } as unknown) as IInterpreterPathService,
            ({
                getActiveInterpreter: () => ({ version: { major: 2, minor: 7 } }),
                onDidChangeInterpreterInformation: () => {
                    /* do nothing */
                },
            } as unknown) as IInterpreterService,
            {} as IEnvironmentVariablesProvider,
            ({
                isTrusted: false,
                getWorkspaceFolder: (uri: Uri) => ({ uri }),
                onDidChangeConfiguration: () => {
                    /* do nothing */
                },
                onDidChangeWorkspaceFolders: () => {
                    /* do nothing */
                },
            } as unknown) as IWorkspaceService,
            ({
                registerCommand: () => {
                    /* do nothing */
                },
            } as unknown) as ICommandManager,
            {} as IFileSystem,
            ({
                getExtension: () => undefined,
                onDidChange: () => {
                    /* do nothing */
                },
            } as unknown) as IExtensions,
            {} as IApplicationShell,
            disposables,
        );
        watcher.register();

        await watcher.startLanguageServer(LanguageServerType.Jedi);

        assert.ok(startLanguageServerStub.calledOnce);
    });

    [
        {
            languageServer: LanguageServerType.Jedi,
            multiLS: true,
            extensionLSCls: JediLSExtensionManager,
            lsManagerCls: JediLanguageServerManager,
        },
        {
            languageServer: LanguageServerType.Node,
            multiLS: false,
            extensionLSCls: PylanceLSExtensionManager,
            lsManagerCls: NodeLanguageServerManager,
        },
        {
            languageServer: LanguageServerType.None,
            multiLS: false,
            extensionLSCls: NoneLSExtensionManager,
            lsManagerCls: undefined,
        },
    ].forEach(({ languageServer, multiLS, extensionLSCls, lsManagerCls }) => {
        test(`When starting language servers with different resources, ${
            multiLS ? 'multiple' : 'a single'
        } language server${multiLS ? 's' : ''} should be instantiated when using ${languageServer}`, async () => {
            const getActiveInterpreterStub = sandbox.stub();
            getActiveInterpreterStub.onFirstCall().returns({ path: 'folder1/python', version: { major: 3, minor: 9 } });
            getActiveInterpreterStub
                .onSecondCall()
                .returns({ path: 'folder2/python', version: { major: 3, minor: 10 } });
            const startLanguageServerStub = sandbox.stub(extensionLSCls.prototype, 'startLanguageServer');
            startLanguageServerStub.returns(Promise.resolve());
            const stopLanguageServerStub = sandbox.stub(extensionLSCls.prototype, 'stopLanguageServer');
            sandbox.stub(extensionLSCls.prototype, 'canStartLanguageServer').returns(true);

            watcher = new LanguageServerWatcher(
                {} as IServiceContainer,
                {} as ILanguageServerOutputChannel,
                {
                    getSettings: () => ({ languageServer }),
                } as IConfigurationService,
                {} as IExperimentService,
                ({
                    getActiveWorkspaceUri: () => undefined,
                } as unknown) as IInterpreterHelper,
                ({
                    onDidChange: () => {
                        /* do nothing */
                    },
                } as unknown) as IInterpreterPathService,
                ({
                    getActiveInterpreter: getActiveInterpreterStub,
                    onDidChangeInterpreterInformation: () => {
                        /* do nothing */
                    },
                } as unknown) as IInterpreterService,
                {} as IEnvironmentVariablesProvider,
                ({
                    isTrusted: true,
                    getWorkspaceFolder: (uri: Uri) => ({ uri }),
                    onDidChangeConfiguration: () => {
                        /* do nothing */
                    },
                    onDidChangeWorkspaceFolders: () => {
                        /* do nothing */
                    },
                } as unknown) as IWorkspaceService,
                ({
                    registerCommand: () => {
                        /* do nothing */
                    },
                } as unknown) as ICommandManager,
                {} as IFileSystem,
                ({
                    getExtension: () => undefined,
                    onDidChange: () => {
                        /* do nothing */
                    },
                } as unknown) as IExtensions,
                ({
                    showWarningMessage: () => Promise.resolve(undefined),
                } as unknown) as IApplicationShell,
                disposables,
            );
            watcher.register();

            await watcher.startLanguageServer(languageServer, Uri.parse('folder1'));
            await watcher.startLanguageServer(languageServer, Uri.parse('folder2'));

            // If multiLS set to true, then we expect to have called startLanguageServer twice.
            // If multiLS set to false, then we expect to have called startLanguageServer once.
            assert.ok(startLanguageServerStub.calledTwice === multiLS);
            assert.ok(startLanguageServerStub.calledOnce === !multiLS);
            assert.ok(getActiveInterpreterStub.calledTwice);
            assert.ok(stopLanguageServerStub.notCalled);
        });

        test(`${languageServer} language server(s) should ${
            multiLS ? '' : 'not'
        } be stopped if a workspace gets removed from the current project`, async () => {
            sandbox.stub(extensionLSCls.prototype, 'startLanguageServer').returns(Promise.resolve());
            if (lsManagerCls) {
                sandbox.stub(lsManagerCls.prototype, 'dispose').returns();
            }

            const stopLanguageServerStub = sandbox.stub(extensionLSCls.prototype, 'stopLanguageServer');
            stopLanguageServerStub.returns(Promise.resolve());

            let onDidChangeWorkspaceFoldersListener: (event: WorkspaceFoldersChangeEvent) => Promise<void> = () =>
                Promise.resolve();

            const workspaceService = ({
                getWorkspaceFolder: (uri: Uri) => ({ uri }),
                onDidChangeConfiguration: () => {
                    /* do nothing */
                },
                onDidChangeWorkspaceFolders: (listener: (event: WorkspaceFoldersChangeEvent) => Promise<void>) => {
                    onDidChangeWorkspaceFoldersListener = listener;
                },
                workspaceFolders: [{ uri: Uri.parse('workspace1') }, { uri: Uri.parse('workspace2') }],
                isTrusted: true,
            } as unknown) as IWorkspaceService;

            watcher = new LanguageServerWatcher(
                {} as IServiceContainer,
                {} as ILanguageServerOutputChannel,
                {
                    getSettings: () => ({ languageServer }),
                } as IConfigurationService,
                {} as IExperimentService,
                ({
                    getActiveWorkspaceUri: () => undefined,
                } as unknown) as IInterpreterHelper,
                ({
                    onDidChange: () => {
                        /* do nothing */
                    },
                } as unknown) as IInterpreterPathService,
                ({
                    getActiveInterpreter: () => ({ version: { major: 3, minor: 7 } }),
                    onDidChangeInterpreterInformation: () => {
                        /* do nothing */
                    },
                } as unknown) as IInterpreterService,
                {} as IEnvironmentVariablesProvider,
                workspaceService,
                ({
                    registerCommand: () => {
                        /* do nothing */
                    },
                } as unknown) as ICommandManager,
                {} as IFileSystem,
                ({
                    getExtension: () => undefined,
                    onDidChange: () => {
                        /* do nothing */
                    },
                } as unknown) as IExtensions,
                ({
                    showWarningMessage: () => Promise.resolve(undefined),
                } as unknown) as IApplicationShell,
                disposables,
            );
            watcher.register();

            await watcher.startLanguageServer(languageServer, Uri.parse('workspace1'));
            await watcher.startLanguageServer(languageServer, Uri.parse('workspace2'));

            await onDidChangeWorkspaceFoldersListener({
                added: [],
                removed: [{ uri: Uri.parse('workspace2') } as WorkspaceFolder],
            });

            // If multiLS set to true, then we expect to have stopped a language server.
            // If multiLS set to false, then we expect to not have stopped a language server.
            assert.ok(stopLanguageServerStub.calledOnce === multiLS);
            assert.ok(stopLanguageServerStub.notCalled === !multiLS);
        });
    });

    test('The language server should be restarted if the interpreter info changed', async () => {
        const info = ({
            envPath: 'foo',
            path: 'path/to/foo/bin/python',
        } as unknown) as PythonEnvironment;

        let onDidChangeInfoListener: (event: PythonEnvironment) => Promise<void> = () => Promise.resolve();

        const interpreterService = ({
            onDidChangeInterpreterInformation: (
                listener: (event: PythonEnvironment) => Promise<void>,
                thisArg: unknown,
            ): void => {
                onDidChangeInfoListener = listener.bind(thisArg);
            },
            getActiveInterpreter: () => ({
                envPath: 'foo',
                path: 'path/to/foo',
            }),
        } as unknown) as IInterpreterService;

        watcher = new LanguageServerWatcher(
            ({
                get: () => {
                    /* do nothing */
                },
            } as unknown) as IServiceContainer,
            {} as ILanguageServerOutputChannel,
            {
                getSettings: () => ({ languageServer: LanguageServerType.None }),
            } as IConfigurationService,
            {} as IExperimentService,
            ({
                getActiveWorkspaceUri: () => undefined,
            } as unknown) as IInterpreterHelper,
            ({
                onDidChange: () => {
                    /* do nothing */
                },
            } as unknown) as IInterpreterPathService,
            interpreterService,
            ({
                onDidEnvironmentVariablesChange: () => {
                    /* do nothing */
                },
            } as unknown) as IEnvironmentVariablesProvider,
            ({
                isTrusted: true,
                getWorkspaceFolder: (uri: Uri) => ({ uri }),
                onDidChangeConfiguration: () => {
                    /* do nothing */
                },
                onDidChangeWorkspaceFolders: () => {
                    /* do nothing */
                },
            } as unknown) as IWorkspaceService,
            ({
                registerCommand: () => {
                    /* do nothing */
                },
            } as unknown) as ICommandManager,
            {} as IFileSystem,
            ({
                getExtension: () => undefined,
                onDidChange: () => {
                    /* do nothing */
                },
            } as unknown) as IExtensions,
            {} as IApplicationShell,
            disposables,
        );
        watcher.register();

        const startLanguageServerSpy = sandbox.spy((watcher as unknown) as StartAndGet, 'startAndGetLanguageServer');

        await watcher.startLanguageServer(LanguageServerType.None);

        await onDidChangeInfoListener(info);

        // Check that a language server was started twice: Once above, and once after the interpreter info changed.
        assert.ok(startLanguageServerSpy.calledTwice);
    });

    test('The language server should not be restarted if the interpreter info did not change', async () => {
        const info = ({
            envPath: 'foo',
            path: 'path/to/foo',
        } as unknown) as PythonEnvironment;

        let onDidChangeInfoListener: (event: PythonEnvironment) => Promise<void> = () => Promise.resolve();

        const interpreterService = ({
            onDidChangeInterpreterInformation: (
                listener: (event: PythonEnvironment) => Promise<void>,
                thisArg: unknown,
            ): void => {
                onDidChangeInfoListener = listener.bind(thisArg);
            },
            getActiveInterpreter: () => info,
        } as unknown) as IInterpreterService;

        watcher = new LanguageServerWatcher(
            ({
                get: () => {
                    /* do nothing */
                },
            } as unknown) as IServiceContainer,
            {} as ILanguageServerOutputChannel,
            {
                getSettings: () => ({ languageServer: LanguageServerType.None }),
            } as IConfigurationService,
            {} as IExperimentService,
            ({
                getActiveWorkspaceUri: () => undefined,
            } as unknown) as IInterpreterHelper,
            ({
                onDidChange: () => {
                    /* do nothing */
                },
            } as unknown) as IInterpreterPathService,
            interpreterService,
            ({
                onDidEnvironmentVariablesChange: () => {
                    /* do nothing */
                },
            } as unknown) as IEnvironmentVariablesProvider,
            ({
                isTrusted: true,
                getWorkspaceFolder: (uri: Uri) => ({ uri }),
                onDidChangeConfiguration: () => {
                    /* do nothing */
                },
                onDidChangeWorkspaceFolders: () => {
                    /* do nothing */
                },
            } as unknown) as IWorkspaceService,
            ({
                registerCommand: () => {
                    /* do nothing */
                },
            } as unknown) as ICommandManager,
            {} as IFileSystem,
            ({
                getExtension: () => undefined,
                onDidChange: () => {
                    /* do nothing */
                },
            } as unknown) as IExtensions,
            {} as IApplicationShell,
            disposables,
        );
        watcher.register();

        const startLanguageServerSpy = sandbox.spy((watcher as unknown) as StartAndGet, 'startAndGetLanguageServer');

        await watcher.startLanguageServer(LanguageServerType.None);

        await onDidChangeInfoListener(info);

        // Check that a language server was started once: Only when startLanguageServer() was called above.
        assert.ok(startLanguageServerSpy.calledOnce);
    });

    test('The language server should not be restarted if the interpreter info changed but the env path is an empty string', async () => {
        const info = ({
            envPath: '',
            path: 'path/to/foo',
        } as unknown) as PythonEnvironment;

        let onDidChangeInfoListener: (event: PythonEnvironment) => Promise<void> = () => Promise.resolve();

        const interpreterService = ({
            onDidChangeInterpreterInformation: (
                listener: (event: PythonEnvironment) => Promise<void>,
                thisArg: unknown,
            ): void => {
                onDidChangeInfoListener = listener.bind(thisArg);
            },
            getActiveInterpreter: () => ({
                envPath: 'foo',
                path: 'path/to/foo',
            }),
        } as unknown) as IInterpreterService;

        watcher = new LanguageServerWatcher(
            ({
                get: () => {
                    /* do nothing */
                },
            } as unknown) as IServiceContainer,
            {} as ILanguageServerOutputChannel,
            {
                getSettings: () => ({ languageServer: LanguageServerType.None }),
            } as IConfigurationService,
            {} as IExperimentService,
            ({
                getActiveWorkspaceUri: () => undefined,
            } as unknown) as IInterpreterHelper,
            ({
                onDidChange: () => {
                    /* do nothing */
                },
            } as unknown) as IInterpreterPathService,
            interpreterService,
            ({
                onDidEnvironmentVariablesChange: () => {
                    /* do nothing */
                },
            } as unknown) as IEnvironmentVariablesProvider,
            ({
                isTrusted: true,
                getWorkspaceFolder: (uri: Uri) => ({ uri }),
                onDidChangeConfiguration: () => {
                    /* do nothing */
                },
                onDidChangeWorkspaceFolders: () => {
                    /* do nothing */
                },
            } as unknown) as IWorkspaceService,
            ({
                registerCommand: () => {
                    /* do nothing */
                },
            } as unknown) as ICommandManager,
            {} as IFileSystem,
            ({
                getExtension: () => undefined,
                onDidChange: () => {
                    /* do nothing */
                },
            } as unknown) as IExtensions,
            {} as IApplicationShell,
            disposables,
        );
        watcher.register();

        const startLanguageServerSpy = sandbox.spy((watcher as unknown) as StartAndGet, 'startAndGetLanguageServer');

        await watcher.startLanguageServer(LanguageServerType.None);

        await onDidChangeInfoListener(info);

        // Check that a language server was started once: Only when startLanguageServer() was called above.
        assert.ok(startLanguageServerSpy.calledOnce);
    });

    test('The language server should not be restarted if the interpreter info changed but the env path is undefined', async () => {
        const info = ({
            envPath: undefined,
            path: 'path/to/foo',
        } as unknown) as PythonEnvironment;

        let onDidChangeInfoListener: (event: PythonEnvironment) => Promise<void> = () => Promise.resolve();

        const interpreterService = ({
            onDidChangeInterpreterInformation: (
                listener: (event: PythonEnvironment) => Promise<void>,
                thisArg: unknown,
            ): void => {
                onDidChangeInfoListener = listener.bind(thisArg);
            },
            getActiveInterpreter: () => ({
                envPath: 'foo',
                path: 'path/to/foo',
            }),
        } as unknown) as IInterpreterService;

        watcher = new LanguageServerWatcher(
            ({
                get: () => {
                    /* do nothing */
                },
            } as unknown) as IServiceContainer,
            {} as ILanguageServerOutputChannel,
            {
                getSettings: () => ({ languageServer: LanguageServerType.None }),
            } as IConfigurationService,
            {} as IExperimentService,
            ({
                getActiveWorkspaceUri: () => undefined,
            } as unknown) as IInterpreterHelper,
            ({
                onDidChange: () => {
                    /* do nothing */
                },
            } as unknown) as IInterpreterPathService,
            interpreterService,
            ({
                onDidEnvironmentVariablesChange: () => {
                    /* do nothing */
                },
            } as unknown) as IEnvironmentVariablesProvider,
            ({
                isTrusted: true,
                getWorkspaceFolder: (uri: Uri) => ({ uri }),
                onDidChangeConfiguration: () => {
                    /* do nothing */
                },
                onDidChangeWorkspaceFolders: () => {
                    /* do nothing */
                },
            } as unknown) as IWorkspaceService,
            ({
                registerCommand: () => {
                    /* do nothing */
                },
            } as unknown) as ICommandManager,
            {} as IFileSystem,
            ({
                getExtension: () => undefined,
                onDidChange: () => {
                    /* do nothing */
                },
            } as unknown) as IExtensions,
            {} as IApplicationShell,
            disposables,
        );
        watcher.register();

        const startLanguageServerSpy = sandbox.spy((watcher as unknown) as StartAndGet, 'startAndGetLanguageServer');

        await watcher.startLanguageServer(LanguageServerType.None);

        await onDidChangeInfoListener(info);

        // Check that a language server was started once: Only when startLanguageServer() was called above.
        assert.ok(startLanguageServerSpy.calledOnce);
    });
});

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

/**
 * Resolves after the watcher's next call to the given private method has run up to its first await.
 */
function nextCall(watcher: LanguageServerWatcher, method: 'stopLanguageServer' | 'getWorkspaceKey'): Promise<void> {
    const target = (watcher as unknown) as Record<string, (...args: unknown[]) => unknown>;
    const original = target[method];
    const called = createDeferred<void>();
    target[method] = (...args: unknown[]) => {
        delete target[method];
        const result = original.apply(watcher, args);
        called.resolve();
        return result;
    };
    return called.promise;
}

suite('Language server watcher lifetime', () => {
    const sandbox = sinon.createSandbox();

    teardown(() => sandbox.restore());

    function createWatcher(languageServer = LanguageServerType.None, pylance?: Partial<Extension<PylanceApi>>) {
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
        let lookupInterpreter = async () => interpreter;
        const subscription = () => ({ dispose: () => {} });
        const interpreterService = TypeMoq.Mock.ofType<IInterpreterService>();
        interpreterService.setup((s) => s.getActiveInterpreter(TypeMoq.It.isAny())).returns(() => lookupInterpreter());
        interpreterService
            .setup((s) => s.onDidChangeInterpreterInformation(TypeMoq.It.isAny(), TypeMoq.It.isAny()))
            .returns(subscription);
        const workspace = TypeMoq.Mock.ofType<IWorkspaceService>();
        const workspaceFolders = [
            { uri: resource, name: 'project', index: 0 },
            { uri: otherResource, name: 'other', index: 1 },
        ];
        workspace.setup((w) => w.workspaceFolders).returns(() => workspaceFolders.slice(0, 1));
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
            TypeMoq.Mock.ofType<IApplicationShell>().object,
            disposables,
        );
        return {
            watcher,
            disposables,
            resource,
            otherResource,
            changeInterpreter: () => {
                interpreter = { ...firstInterpreter, path: `/python/${++interpreterNumber}` };
            },
            // A different interpreter object for the next lookup only. Later lookups return the cached object,
            // as InterpreterService does for the refresh in the same settings edit.
            changeInterpreterOnce: (ready?: Promise<unknown>) => {
                const cached = interpreter;
                const changed = { ...firstInterpreter, path: `/python/${++interpreterNumber}` };
                let pending = true;
                lookupInterpreter = async () => {
                    if (!pending) {
                        return cached;
                    }
                    pending = false;
                    await ready;
                    return changed;
                };
            },
            setInterpreterLookup: (lookup: () => Promise<PythonEnvironment>) => {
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
        return { clients, factory, firstStopEntered, releaseFirstStop };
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
        const lookup = sandbox.stub().returns(interpreter.promise);
        const start = sandbox.spy(NoneLSExtensionManager.prototype, 'startLanguageServer');
        setInterpreterLookup(lookup);

        const starting = watcher.startLanguageServer(LanguageServerType.None, resource);
        assert.ok(lookup.calledOnce);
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

    for (const target of [LanguageServerType.None, LanguageServerType.Jedi]) {
        test(`Activating another folder while Pylance retires for a switch to ${target} keeps the retiring manager`, async () => {
            const stopping = createDeferred();
            const release = createDeferred();
            const companion = createCompanion();
            companion.stop.callsFake(async () => {
                stopping.resolve();
                await release.promise;
            });
            const jediClient = createNativeClient();
            const jediFactory = sandbox
                .stub(JediLanguageClientFactory.prototype, 'createLanguageClient')
                .resolves((jediClient as unknown) as LanguageClient);
            const { watcher, disposables, resource, otherResource, changeLanguageServer } = createWatcher(
                LanguageServerType.Node,
                companionExtension(companion),
            );
            try {
                await watcher.activate(resource);
                const pylanceServer = await watcher.get(resource);
                const switching = changeLanguageServer(target);
                await Promise.race([stopping.promise, switching]);
                assert.ok(stopping.completed);

                // Opening a file from a folder that has not been activated yet still uses the published type.
                // It reuses the retiring manager instead of waiting for its stop.
                await watcher.activate(otherResource);
                assert.ok(watcher['activeLanguageServers'].get(pylanceServer)?.shutdown);
                release.resolve();
                await switching;

                sinon.assert.calledOnce(companion.start);
                sinon.assert.calledOnce(companion.stop);
                assert.strictEqual(watcher.languageServerType, target);
                const activeServer = await watcher.get(resource);
                assert.deepStrictEqual([...watcher['activeLanguageServers'].keys()], [activeServer]);
                if (target === LanguageServerType.Jedi) {
                    assert.ok(activeServer instanceof JediLSExtensionManager);
                    assert.deepStrictEqual([...watcher['workspaceLanguageServers'].keys()], [resource.fsPath]);
                    sinon.assert.calledOnce(jediFactory);
                    sinon.assert.calledOnce(jediClient.start);
                } else {
                    assert.ok(activeServer instanceof NoneLSExtensionManager);
                    assert.deepStrictEqual([...watcher['workspaceLanguageServers'].keys()], ['None']);
                    sinon.assert.notCalled(jediFactory);
                }
            } finally {
                release.resolve();
                await Promise.all(disposables.map((disposable) => disposable.dispose()));
            }
            sinon.assert.calledOnce(companion.stop);
        });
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

    for (const target of [LanguageServerType.Node, LanguageServerType.None]) {
        test(`An interpreter change activation that joins a switch from Jedi to ${target} does not recreate Jedi`, async () => {
            const companion = createCompanion();
            const jedi = createJediClients();
            const lookupReady = createDeferred();
            const { watcher, disposables, resource, changeInterpreterOnce, setLanguageServer } = createWatcher(
                LanguageServerType.Jedi,
                companionExtension(companion),
            );
            try {
                await watcher.activate(resource);
                const jediServer = await watcher.get(resource);

                // One settings edit changes python.defaultInterpreterPath and python.languageServer.
                // The interpreter path listener runs first and activates with the published Jedi type.
                changeInterpreterOnce(lookupReady.promise);
                const activating = watcher.activate(undefined);
                setLanguageServer(target);
                const refreshing = watcher['refreshLanguageServer'](resource);
                await Promise.race([jedi.firstStopEntered.promise, refreshing]);
                assert.ok(jedi.firstStopEntered.completed);
                const joined = nextCall(watcher, 'stopLanguageServer');
                lookupReady.resolve();
                await joined;
                jedi.releaseFirstStop.resolve();
                await Promise.all([refreshing, activating]);

                const activeServer = await watcher.get(resource);
                assert.strictEqual(watcher['activeLanguageServers'].has(jediServer), false);
                sinon.assert.calledOnce(jedi.factory);
                if (target === LanguageServerType.Node) {
                    assert.ok(activeServer instanceof PylanceLSExtensionManager);
                    assertActiveServer(watcher, activeServer, target, ['Pylance']);
                    sinon.assert.calledOnce(companion.start);
                } else {
                    assert.ok(activeServer instanceof NoneLSExtensionManager);
                    assertActiveServer(watcher, activeServer, target, ['None']);
                    sinon.assert.notCalled(companion.start);
                }
            } finally {
                lookupReady.resolve();
                jedi.releaseFirstStop.resolve();
                await Promise.all(disposables.map((disposable) => disposable.dispose()));
            }
        });

        test(`An activation waiting for Jedi to retire for a switch to ${target} does not recreate Jedi`, async () => {
            const companion = createCompanion();
            const jedi = createJediClients();
            const { watcher, disposables, resource, changeLanguageServer } = createWatcher(
                LanguageServerType.Jedi,
                companionExtension(companion),
            );
            try {
                await watcher.activate(resource);
                const switching = changeLanguageServer(target);
                await Promise.race([jedi.firstStopEntered.promise, switching]);
                assert.ok(jedi.firstStopEntered.completed);

                // The same folder activates with the published Jedi type and the same interpreter.
                const waiting = nextCall(watcher, 'getWorkspaceKey');
                const activating = watcher.activate(resource);
                await waiting;
                jedi.releaseFirstStop.resolve();
                await Promise.all([switching, activating]);

                const activeServer = await watcher.get(resource);
                sinon.assert.calledOnce(jedi.factory);
                if (target === LanguageServerType.Node) {
                    assert.ok(activeServer instanceof PylanceLSExtensionManager);
                    assertActiveServer(watcher, activeServer, target, ['Pylance']);
                    sinon.assert.calledOnce(companion.start);
                } else {
                    assert.ok(activeServer instanceof NoneLSExtensionManager);
                    assertActiveServer(watcher, activeServer, target, ['None']);
                    sinon.assert.notCalled(companion.start);
                }
            } finally {
                jedi.releaseFirstStop.resolve();
                await Promise.all(disposables.map((disposable) => disposable.dispose()));
            }
        });
    }

    for (const target of [LanguageServerType.Jedi, LanguageServerType.None]) {
        test(`An interpreter information activation that joins a switch from Pylance to ${target} does not recreate Pylance`, async () => {
            const stopping = createDeferred();
            const release = createDeferred();
            const companion = createCompanion();
            companion.stop.callsFake(async () => {
                stopping.resolve();
                await release.promise;
            });
            const jedi = createJediClients();
            jedi.releaseFirstStop.resolve();
            const { watcher, disposables, resource, changeInterpreterOnce, changeLanguageServer } = createWatcher(
                LanguageServerType.Node,
                companionExtension(companion),
            );
            try {
                await watcher.activate(resource);
                const pylanceServer = await watcher.get(resource);
                const switching = changeLanguageServer(target);
                await Promise.race([stopping.promise, switching]);
                assert.ok(stopping.completed);

                // onDidChangeInterpreterInformation re-activates the folder with the published Pylance type,
                // and only this lookup sees a new interpreter object.
                changeInterpreterOnce();
                const joined = nextCall(watcher, 'stopLanguageServer');
                const activating = watcher.activate(resource);
                await joined;
                release.resolve();
                await Promise.all([switching, activating]);

                const activeServer = await watcher.get(resource);
                assert.strictEqual(watcher['activeLanguageServers'].has(pylanceServer), false);
                sinon.assert.calledOnce(companion.start);
                sinon.assert.calledOnce(companion.stop);
                if (target === LanguageServerType.Jedi) {
                    assert.ok(activeServer instanceof JediLSExtensionManager);
                    assertActiveServer(watcher, activeServer, target, [resource.fsPath]);
                    sinon.assert.calledOnce(jedi.factory);
                    sinon.assert.calledOnce(jedi.clients[0].start);
                } else {
                    assert.ok(activeServer instanceof NoneLSExtensionManager);
                    assertActiveServer(watcher, activeServer, target, ['None']);
                    sinon.assert.notCalled(jedi.factory);
                }
            } finally {
                release.resolve();
                await Promise.all(disposables.map((disposable) => disposable.dispose()));
            }
            sinon.assert.calledOnce(companion.stop);
        });
    }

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

    test('Shutdown while an activation waits for the same Jedi folder to retire does not start a replacement', async () => {
        const jedi = createJediClients();
        const { watcher, disposables, resource } = createWatcher(LanguageServerType.Jedi);
        try {
            await watcher.activate(resource);
            // Removing the workspace folder retires its Jedi server.
            const removing = watcher['onDidChangeWorkspaceFolders'](({
                added: [],
                removed: [{ uri: resource, name: 'project', index: 0 }],
            } as unknown) as WorkspaceFoldersChangeEvent);
            await Promise.race([jedi.firstStopEntered.promise, removing]);
            assert.ok(jedi.firstStopEntered.completed);

            const waiting = nextCall(watcher, 'getWorkspaceKey');
            const activating = watcher.activate(resource);
            await waiting;
            const shuttingDown = Promise.all(disposables.map((disposable) => disposable.dispose()));
            jedi.releaseFirstStop.resolve();
            await Promise.all([removing, activating, shuttingDown]);

            sinon.assert.calledOnce(jedi.factory);
            sinon.assert.calledOnce(jedi.clients[0].start);
            assert.strictEqual(watcher['activeLanguageServers'].size, 0);
            assert.strictEqual(watcher['workspaceLanguageServers'].size, 0);
        } finally {
            jedi.releaseFirstStop.resolve();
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
        const startLanguageServerSpy = sandbox.spy(watcher, 'startLanguageServer');

        await watcher.startLanguageServer(LanguageServerType.None);

        await onDidChangeConfigListener({ affectsConfiguration: () => false });

        // Check that startLanguageServer was only called once: When we called it above.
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
        sandbox.replace(watcher, 'startLanguageServer', startLanguageServerFake);
        await watcher.startLanguageServer(LanguageServerType.None);

        await onDidChangeConfigListener({ affectsConfiguration: () => true });

        // Check that startLanguageServer was called twice: When we called it above, and implicitly because of the event.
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

        const startLanguageServerSpy = sandbox.spy(watcher, 'startLanguageServer');

        await watcher.startLanguageServer(LanguageServerType.None);

        await onDidChangeInfoListener(info);

        // Check that startLanguageServer was called twice: Once above, and once after the interpreter info changed.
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

        const startLanguageServerSpy = sandbox.spy(watcher, 'startLanguageServer');

        await watcher.startLanguageServer(LanguageServerType.None);

        await onDidChangeInfoListener(info);

        // Check that startLanguageServer was called once: Only when startLanguageServer() was called above.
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

        const startLanguageServerSpy = sandbox.spy(watcher, 'startLanguageServer');

        await watcher.startLanguageServer(LanguageServerType.None);

        await onDidChangeInfoListener(info);

        // Check that startLanguageServer was called once: Only when startLanguageServer() was called above.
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

        const startLanguageServerSpy = sandbox.spy(watcher, 'startLanguageServer');

        await watcher.startLanguageServer(LanguageServerType.None);

        await onDidChangeInfoListener(info);

        // Check that startLanguageServer was called once: Only when startLanguageServer() was called above.
        assert.ok(startLanguageServerSpy.calledOnce);
    });
});

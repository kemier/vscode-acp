// Plain-node unit-test only: serve a minimal fake 'vscode' module so classes
// that transitively import vscode (e.g. via Logger) can be required under
// mocha. Real vscode-run tests (vscode-test harness) are unaffected because
// they don't load this file.
const Module = require('module');
const { pathToFileURL, fileURLToPath } = require('url');
const path = require('path');

/**
 * A Uri stand-in good enough for the extension's real usage.
 *
 * This used to be `{ file: (p) => ({ fsPath: p, scheme: 'file' }) }`, which is
 * missing toString(). Production code does `vscode.Uri.file(p).toString()`
 * (ContextBlockBuilder.fileUri), so it received Object.prototype.toString's
 * "[object Object]" — a STRING, which is why the failures read
 * "Expected file:/// prefix, got [object Object]" instead of throwing: the
 * assertion's startsWith() ran fine and just returned false. Five tests failed
 * on a shim gap, not on a product defect.
 *
 * pathToFileURL/fileURLToPath do the percent-encoding, so file URIs match what
 * the real API produces (spaces become %20, separators stay bare).
 */
class ShimUri {
  constructor(scheme, authority, uriPath, query, fragment) {
    this.scheme = scheme;
    this.authority = authority || '';
    this.path = uriPath || '';
    this.query = query || '';
    this.fragment = fragment || '';
  }

  /** Local filesystem path for file: URIs; the path itself otherwise. */
  get fsPath() {
    if (this.scheme !== 'file') {
      return this.path;
    }
    try {
      return fileURLToPath(this.toString());
    } catch {
      return this.path;
    }
  }

  with(change) {
    const next = new ShimUri(
      change.scheme !== undefined ? change.scheme : this.scheme,
      change.authority !== undefined ? change.authority : this.authority,
      change.path !== undefined ? change.path : this.path,
      change.query !== undefined ? change.query : this.query,
      change.fragment !== undefined ? change.fragment : this.fragment,
    );
    return next;
  }

  toString() {
    let out = `${this.scheme}://`;
    if (this.authority) {
      out += this.authority;
    }
    out += this.path;
    if (this.query) {
      out += `?${this.query}`;
    }
    if (this.fragment) {
      out += `#${this.fragment}`;
    }
    return out;
  }

  static file(fsPath) {
    // pathToFileURL requires an absolute path, exactly like the real API.
    return ShimUri.parse(pathToFileURL(String(fsPath)).toString());
  }

  static parse(value) {
    const s = String(value);
    const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(s);
    if (!schemeMatch) {
      // Not scheme-qualified: keep it recoverable via toString().
      const u = new ShimUri('', '', s);
      return u;
    }
    let rest = s.slice(schemeMatch[0].length);
    let fragment = '';
    const hashAt = rest.indexOf('#');
    if (hashAt >= 0) {
      fragment = rest.slice(hashAt + 1);
      rest = rest.slice(0, hashAt);
    }
    let query = '';
    const queryAt = rest.indexOf('?');
    if (queryAt >= 0) {
      query = rest.slice(queryAt + 1);
      rest = rest.slice(0, queryAt);
    }
    // authority runs to the first '/' (empty for file:// URLs)
    const slashAt = rest.indexOf('/');
    const authority = slashAt >= 0 ? rest.slice(0, slashAt) : '';
    const uriPath = slashAt >= 0 ? rest.slice(slashAt) : '';
    return new ShimUri(schemeMatch[1], authority, uriPath, query, fragment);
  }

  static joinPath(base, ...segments) {
    const root = ShimUri.parse(String(base));
    let joined = root.path.replace(/\/+$/, '');
    for (const seg of segments) {
      const s = String(seg);
      joined += (joined.endsWith('/') ? '' : '/') + s.replace(/^\/+/, '');
    }
    return root.with({ path: joined });
  }
}

const originalLoad = Module._load;

/**
 * In-memory workspace configuration.
 *
 * Was a literal with one hardcoded value and NO update(), so any test that
 * wrote a setting (logger.test.ts) died on "Cannot read properties of undefined
 * (reading 'Global')" — vscode.ConfigurationTarget did not exist either.
 *
 * A store is faithful here because production re-reads on every call: Logger
 * does `getConfiguration('acp').get(...)` inside logTraffic/logStderr with no
 * onDidChangeConfiguration listener, so mutation is observed immediately with no
 * event plumbing. Tests that need isolation should reset in teardown, as
 * logger.test.ts already does.
 */
const configStore = new Map();
// The one value CompanionRecorder tests depend on, preserved from the old
// hardcoded literal.
configStore.set('acp.voice', new Map([['windowsRecorder', 'auto']]));

function getConfiguration(section) {
  const name = section === undefined ? '' : String(section);
  const bucket = () => {
    let m = configStore.get(name);
    if (!m) {
      m = new Map();
      configStore.set(name, m);
    }
    return m;
  };
  return {
    get: (key, def) => {
      const m = configStore.get(name);
      return m && m.has(key) ? m.get(key) : def;
    },
    has: (key) => {
      const m = configStore.get(name);
      return !!m && m.has(key);
    },
    update: async (key, value) => {
      bucket().set(String(key), value);
    },
  };
}
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') {
    const outputChannel = () => ({
      appendLine: () => {},
      append: () => {},
      clear: () => {},
      show: () => {},
      hide: () => {},
      dispose: () => {},
      name: 'test-output-channel',
    });
    // Fake command registry shared with CompanionRecorder tests. The companion
    // bridge drives the local recorder purely by command id, so the shim must
    // let tests register and execute those commands.
    const reg = (globalThis.__acpTestCommands ||= new Map());
    const commands = {
      registerCommand: (id, fn) => {
        reg.set(id, fn);
        return { dispose: () => reg.delete(id) };
      },
      executeCommand: (id, ...args) => {
        const fn = reg.get(id);
        if (!fn) {
          return Promise.reject(new Error(`Command not found: ${id}`));
        }
        return Promise.resolve(fn(...args));
      },
      getCommands: async () => [...reg.keys()],
    };
    return {
      workspace: {
        getConfiguration,
        openTextDocument: async () => ({ getText: () => '' }),
      },
      window: {
        showInformationMessage: () => undefined,
        showErrorMessage: () => undefined,
        createOutputChannel: outputChannel,
        createDiagnosticCollection: () => ({ set: () => {}, dispose: () => {} }),
        // TerminalHandler opens a Pseudoterminal-backed terminal per createTerminal.
        createTerminal: () => ({ dispose: () => {}, show: () => {}, hide: () => {} }),
      },
      commands,
      env: { remoteName: globalThis.__acpTestRemoteName, clipboard: { writeText: async () => {} } },
      EventEmitter: class { event(){}; fire(){}; dispose(){} },
      Uri: ShimUri,
      Disposable: class { dispose(){} },
      // Values match the real API's, since update() stores them verbatim.
      ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    };
  }
  return originalLoad.apply(this, arguments);
};

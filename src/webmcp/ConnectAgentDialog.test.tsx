import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ConnectAgentDialog,
  DisableBridgeConfirmDialog,
  buildAgentLlmsCommand,
  buildAgentSetupPrompt,
} from './ConnectAgentDialog';
import { WEBMCP_OPT_IN_KEY } from '../webmcp';

afterEach(() => {
  vi.unstubAllGlobals();
});

function fakeStorage(initial: Record<string, string> = {}): Storage {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
    clear: () => data.clear(),
    key: (index) => Array.from(data.keys())[index] ?? null,
    get length() {
      return data.size;
    },
  };
}

describe('buildAgentSetupPrompt', () => {
  it('is a paste-ready block naming the relay server, port, tab caveat and provenance', () => {
    const prompt = buildAgentSetupPrompt('https://ppd.example/');
    expect(prompt).toContain('https://ppd.example');
    expect(prompt).not.toContain('https://ppd.example//');
    expect(prompt).toContain('Connect an MCP-capable agent to PPBoard');
    expect(prompt).not.toContain('Personal Productivity Dashboard');
    expect(prompt).toContain('mcpServers');
    expect(prompt).toContain('"productivity-dashboard"');
    expect(prompt).toContain('npx');
    expect(prompt).toContain('-y');
    expect(prompt).toContain('@mcp-b/webmcp-local-relay@latest');
    expect(prompt).toContain('127.0.0.1:9333');
    expect(prompt).toContain('background tab works');
    expect(prompt).toContain('closed tab cannot be reached');
    expect(prompt).toContain('Allow AI agent access');
    expect(prompt).not.toContain('Enable browser WebMCP bridge');
    expect(prompt).toContain("actor: 'agent'");
    expect(prompt).toContain('Activity Log');
    expect(prompt).toContain('34 domain tools');
    expect(prompt).toContain('delete_note');
  });
});

describe('buildAgentLlmsCommand', () => {
  it('points at the static llms.txt without a double slash', () => {
    expect(buildAgentLlmsCommand('https://ppd.example/')).toBe(
      'Set up PPBoard — https://ppd.example/llms.txt',
    );
    expect(buildAgentLlmsCommand('http://127.0.0.1:5173')).toBe(
      'Set up PPBoard — http://127.0.0.1:5173/llms.txt',
    );
  });
});

describe('ConnectAgentDialog', () => {
  it('renders the compact header trigger button with the shell tool classes and status dot', () => {
    vi.stubGlobal('window', {
      location: { protocol: 'https:', origin: 'https://ppd.example' },
      localStorage: fakeStorage(),
    });
    const html = renderToStaticMarkup(<ConnectAgentDialog />);
    expect(html).toContain('aria-label="Connect AI Agent"');
    expect(html).toContain('shell-tool shell-agent-trigger motion-press');
    expect(html).toContain('data-status="off"');
    expect(html).toContain('shell-agent-dot');
    expect(html).toContain('AI Agent');
  });

  it('opens minimal: concise subtitle, unified toggle row and a command-copy bar with no prompt wall', () => {
    vi.stubGlobal('window', {
      location: { protocol: 'https:', origin: 'https://ppd.example' },
      localStorage: fakeStorage(),
    });
    vi.stubGlobal('document', {});
    vi.stubGlobal('navigator', {});
    const html = renderToStaticMarkup(<ConnectAgentDialog initialOpen origin="https://ppd.example" />);
    expect(html).toContain('Connect AI Agent');
    expect(html).toContain('Let an AI assistant read and schedule blocks directly on this tab.');
    expect(html).toContain('data-status="off"');
    expect(html).toContain('WebMCP bridge · Off');
    expect(html).toContain('Turn on to let external and browser-native AI agents use this tab.');
    expect(html).not.toContain('polyfill');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('aria-label="Allow AI agent access"');
    expect(html).toContain('aria-label="Close"');
    expect(html).toContain('data-slot="switch"');
    expect(html).toContain('data-slot="switch-thumb"');
    expect(html).toContain('Connect an external AI agent');
    expect(html).not.toContain('Give this to your agent');
    expect(html).toContain('agent-dialog-command-box');
    expect(html).toContain('agent-dialog-command-text');
    expect(html).toContain(
      'Set up PPBoard — https://ppd.example/llms.txt',
    );
    expect(html).toContain('class="agent-dialog-copy"');
    expect(html).not.toContain('aria-label="Copy the command for your agent"');
    expect(html).toContain('data-copied="false"');
    expect(html).toContain('>Copy</button>');
    expect(html).toContain('class="agent-dialog-copy-full"');
    expect(html).toContain('Copy full offline prompt');
    expect(html).not.toContain('Copy instructions for your agent');
    expect(html).not.toContain('<pre');
    expect(html).not.toContain('agent-dialog-prompt');
    expect(html).not.toContain('agent-dialog-status-row');
    expect(html).not.toContain('@mcp-b/webmcp-local-relay');
    expect(html).not.toContain('ws://127.0.0.1');
  });

  it('reports the relay status when opted in without a native model context', () => {
    vi.stubGlobal('window', {
      location: { protocol: 'https:', origin: 'https://ppd.example' },
      localStorage: fakeStorage({ [WEBMCP_OPT_IN_KEY]: 'true' }),
    });
    vi.stubGlobal('document', {});
    vi.stubGlobal('navigator', {});
    const html = renderToStaticMarkup(<ConnectAgentDialog initialOpen />);
    expect(html).toContain('data-status="relay"');
    expect(html).toContain('WebMCP bridge · Active');
    expect(html).toContain(
      'Ready for external and browser-native AI agents (works in the background until closed).',
    );
    expect(html).not.toContain('polyfill');
  });

  it('does not report a navigator.modelContext stub without registerTool as native', () => {
    vi.stubGlobal('window', {
      location: { protocol: 'https:', origin: 'https://ppd.example' },
      localStorage: fakeStorage({ [WEBMCP_OPT_IN_KEY]: 'true' }),
    });
    vi.stubGlobal('document', {});
    vi.stubGlobal('navigator', { modelContext: {} });
    const html = renderToStaticMarkup(<ConnectAgentDialog initialOpen />);
    expect(html).toContain('data-status="relay"');
    expect(html).toContain('WebMCP bridge · Active');
    expect(html).not.toContain('data-status="native"');
    expect(html).not.toContain('Browser AI + Relay');
    expect(html).not.toContain('Browser AI detected');
  });

  it('reports native browser AI as active or merely ready', () => {
    vi.stubGlobal('window', {
      location: { protocol: 'https:', origin: 'https://ppd.example' },
      localStorage: fakeStorage({ [WEBMCP_OPT_IN_KEY]: 'true' }),
    });
    vi.stubGlobal('document', { modelContext: { registerTool: () => undefined } });
    vi.stubGlobal('navigator', {});
    const activeHtml = renderToStaticMarkup(<ConnectAgentDialog initialOpen />);
    expect(activeHtml).toContain('data-status="native"');
    expect(activeHtml).toContain('WebMCP · Active (Browser AI + Relay)');
    expect(activeHtml).toContain(
      'Ready for browser-native and external AI agents (works in the background until closed).',
    );
    expect(activeHtml).not.toContain('polyfill');

    vi.stubGlobal('window', {
      location: { protocol: 'https:', origin: 'https://ppd.example' },
      localStorage: fakeStorage(),
    });
    vi.stubGlobal('document', { modelContext: { registerTool: () => undefined } });
    vi.stubGlobal('navigator', {});
    const detectedHtml = renderToStaticMarkup(<ConnectAgentDialog initialOpen />);
    expect(detectedHtml).toContain('data-status="off"');
    expect(detectedHtml).toContain('WebMCP · Off (Browser AI detected)');
    expect(detectedHtml).toContain(
      'Turn on to let browser-native and external AI agents use this tab.',
    );
    expect(detectedHtml).not.toContain('polyfill');
  });

  it('reports file-blocked mode clearly', () => {
    vi.stubGlobal('window', {
      location: { protocol: 'file:', origin: 'null' },
      localStorage: fakeStorage(),
    });
    vi.stubGlobal('document', {});
    vi.stubGlobal('navigator', {});
    const fileHtml = renderToStaticMarkup(<ConnectAgentDialog initialOpen />);
    expect(fileHtml).toContain('data-status="blocked"');
    expect(fileHtml).toContain('Unavailable on file://');
    expect(fileHtml).toContain('Open the dashboard over http(s) to connect an AI agent.');
  });

  it('renders an accessible confirmation dialog before disabling the bridge', () => {
    const html = renderToStaticMarkup(
      <DisableBridgeConfirmDialog
        open
        onOpenChange={() => undefined}
        onConfirm={() => undefined}
      />,
    );
    expect(html).toContain('Turn off WebMCP bridge?');
    expect(html).toContain('local relay and browser-native WebMCP');
    expect(html).toContain('id="agent-disable-cancel"');
    expect(html).toContain('>Cancel<');
    expect(html).toContain('>Turn off bridge<');
  });
});

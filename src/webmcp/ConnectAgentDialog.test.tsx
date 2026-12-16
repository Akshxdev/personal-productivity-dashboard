import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ConnectAgentDialog,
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
    expect(prompt).toContain('mcpServers');
    expect(prompt).toContain('"productivity-dashboard"');
    expect(prompt).toContain('npx');
    expect(prompt).toContain('-y');
    expect(prompt).toContain('@mcp-b/webmcp-local-relay');
    expect(prompt).toContain('127.0.0.1:9333');
    expect(prompt).toContain('background tab works');
    expect(prompt).toContain('closed tab cannot be reached');
    expect(prompt).toContain("actor: 'agent'");
    expect(prompt).toContain('Activity Log');
    expect(prompt).toContain('30 domain tools');
  });
});

describe('ConnectAgentDialog', () => {
  it('renders the compact header trigger button with the shell tool classes', () => {
    vi.stubGlobal('window', {
      location: { protocol: 'https:', origin: 'https://ppd.example' },
      localStorage: fakeStorage(),
    });
    const html = renderToStaticMarkup(<ConnectAgentDialog />);
    expect(html).toContain('aria-label="Connect AI Agent"');
    expect(html).toContain('shell-tool shell-agent-trigger motion-press');
    expect(html).toContain('AI Agent');
  });

  it('opens with the opt-in switch, Off status, prompt and copy action', () => {
    vi.stubGlobal('window', {
      location: { protocol: 'https:', origin: 'https://ppd.example' },
      localStorage: fakeStorage(),
    });
    vi.stubGlobal('document', {});
    vi.stubGlobal('navigator', {});
    const html = renderToStaticMarkup(<ConnectAgentDialog initialOpen origin="https://ppd.example" />);
    expect(html).toContain('Connect AI Agent');
    expect(html).toContain('Enable browser WebMCP bridge');
    expect(html).toContain('Off');
    expect(html).toContain('Copy instructions');
    expect(html).toContain('agent-dialog-prompt');
    expect(html).toContain('@mcp-b/webmcp-local-relay');
    expect(html).toContain('aria-label="Agent setup instructions"');
  });

  it('reports the local relay status when opted in without a native model context', () => {
    vi.stubGlobal('window', {
      location: { protocol: 'https:', origin: 'https://ppd.example' },
      localStorage: fakeStorage({ [WEBMCP_OPT_IN_KEY]: 'true' }),
    });
    vi.stubGlobal('document', {});
    vi.stubGlobal('navigator', {});
    const html = renderToStaticMarkup(<ConnectAgentDialog initialOpen />);
    expect(html).toContain('Active · Local Relay (ws://127.0.0.1:9333)');
  });

  it('reports native mode and file-blocked mode clearly', () => {
    vi.stubGlobal('window', {
      location: { protocol: 'https:', origin: 'https://ppd.example' },
      localStorage: fakeStorage({ [WEBMCP_OPT_IN_KEY]: 'true' }),
    });
    vi.stubGlobal('document', { modelContext: { registerTool: () => undefined } });
    vi.stubGlobal('navigator', {});
    expect(renderToStaticMarkup(<ConnectAgentDialog initialOpen />)).toContain(
      'Active · Native WebMCP',
    );

    vi.stubGlobal('window', {
      location: { protocol: 'file:', origin: 'null' },
      localStorage: fakeStorage(),
    });
    vi.stubGlobal('document', {});
    vi.stubGlobal('navigator', {});
    const fileHtml = renderToStaticMarkup(<ConnectAgentDialog initialOpen />);
    expect(fileHtml).toContain('Blocked on file://');
  });
});

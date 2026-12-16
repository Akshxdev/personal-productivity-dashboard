import { useRef, useState } from 'react';
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from '@ui-sdk/react/dialog';
import { Switch, SwitchThumb } from '@ui-sdk/react/switch';
import type { EngineWorkerPort } from '../api';
import { Icon } from '../ui/Icon';
import {
  WEBMCP_RELAY_PORT,
  detectWebMcpMode,
  disableWebMcpBridge,
  enableWebMcpBridge,
  getWebMcpBridgeMode,
  readWebMcpOptIn,
  writeWebMcpOptIn,
  type WebMcpMode,
} from '../webmcp';
import { getDefaultWorkerPort } from '../worker-boot';
import './ConnectAgentDialog.css';

/**
 * The opt-in setup surface for connecting an external agent over WebMCP.
 *
 * The dialog owns only the preference and the two lifecycle calls:
 * enabling writes the flag, loads the self-hosted polyfill when needed,
 * registers the 30 worker tools and mounts the hidden same-origin relay
 * iframe; disabling removes the iframe and aborts tool registration. The
 * setup prompt is plain text a person can paste into any MCP harness.
 */

export function buildAgentSetupPrompt(origin: string): string {
  const base = origin.replace(/\/+$/, '');
  return `Connect an MCP-capable agent to the Personal Productivity Dashboard at ${base}.

1. Add this stdio MCP server to your agent's MCP configuration:

{
  "mcpServers": {
    "productivity-dashboard": {
      "command": "npx",
      "args": ["-y", "@mcp-b/webmcp-local-relay"]
    }
  }
}

2. Keep this dashboard tab open in the browser. The relay listens on WebSocket port ${WEBMCP_RELAY_PORT} (ws://127.0.0.1:${WEBMCP_RELAY_PORT}) and bridges to the active tab. A background tab works; a closed tab cannot be reached. In the dashboard, open "Connect AI Agent" and turn on "Enable browser WebMCP bridge".

3. The agent can autonomously use 30 domain tools covering the schedule and blocks, sessions and urgent tasks, backlog, habits, ideas, notes and the activity log. Destructive tools (remove_block, drop_backlog_item, retire_habit, drop_idea) execute without a confirmation prompt; wiping or importing the whole record and sealing a day remain human-only.

4. Every write the agent makes is tagged actor: 'agent' in its event payload and marked with an "agent" badge in the Activity Log (query_log includes actor too). Use query_log to verify what happened.`;
}

export interface ConnectAgentDialogProps {
  /** Worker port; omitted uses the active page worker. */
  readonly port?: EngineWorkerPort | null;
  /** Storage override for tests; omitted uses window.localStorage. */
  readonly storage?: Storage | null;
  /** Origin shown in the pasted setup prompt; omitted uses the page origin. */
  readonly origin?: string;
  /** Render open on first paint (used by tests and deep links). */
  readonly initialOpen?: boolean;
}

type StatusKind = 'off' | 'native' | 'relay' | 'blocked';

function statusFor(
  enabled: boolean,
  mode: WebMcpMode,
  bridgeMode: 'native' | 'polyfill' | null,
): { kind: StatusKind; label: string } {
  if (mode === 'file-blocked') {
    return { kind: 'blocked', label: 'Blocked on file://' };
  }
  if (!enabled) return { kind: 'off', label: 'Off' };
  if (bridgeMode === 'native' || (bridgeMode === null && mode === 'native')) {
    return { kind: 'native', label: 'Active · Native WebMCP' };
  }
  return {
    kind: 'relay',
    label: `Active · Local Relay (ws://127.0.0.1:${WEBMCP_RELAY_PORT})`,
  };
}

function pageOrigin(): string {
  if (typeof window === 'undefined') return 'http://localhost:5173';
  try {
    return window.location?.origin || 'http://localhost:5173';
  } catch {
    return 'http://localhost:5173';
  }
}

export function ConnectAgentDialog({
  port,
  storage,
  origin,
  initialOpen = false,
}: ConnectAgentDialogProps = {}) {
  const [open, setOpen] = useState(initialOpen);
  const [enabled, setEnabled] = useState(() => readWebMcpOptIn(storage));
  const [mode, setMode] = useState<WebMcpMode>(() => detectWebMcpMode());
  const [bridgeMode, setBridgeMode] = useState<'native' | 'polyfill' | null>(() =>
    getWebMcpBridgeMode(),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copyNote, setCopyNote] = useState<string | null>(null);
  const promptRef = useRef<HTMLPreElement | null>(null);

  const promptOrigin = origin ?? pageOrigin();
  const prompt = buildAgentSetupPrompt(promptOrigin);
  const status = statusFor(enabled, mode, bridgeMode);

  const refreshRuntime = (): void => {
    setMode(detectWebMcpMode());
    setBridgeMode(getWebMcpBridgeMode());
  };

  const toggle = async (next: boolean): Promise<void> => {
    if (busy) return;
    setError(null);
    if (!next) {
      writeWebMcpOptIn(false, storage);
      disableWebMcpBridge();
      setEnabled(false);
      refreshRuntime();
      return;
    }
    if (detectWebMcpMode() === 'file-blocked') {
      setEnabled(false);
      setMode('file-blocked');
      setError('The local WebMCP bridge cannot run from a file:// page. Open the dashboard over http(s).');
      return;
    }
    writeWebMcpOptIn(true, storage);
    setEnabled(true);
    setBusy(true);
    try {
      const activePort = port !== undefined ? port : getDefaultWorkerPort();
      await enableWebMcpBridge({ port: activePort });
      refreshRuntime();
    } catch (nextError) {
      writeWebMcpOptIn(false, storage);
      disableWebMcpBridge();
      setEnabled(false);
      refreshRuntime();
      setError(
        nextError instanceof Error
          ? nextError.message
          : 'The WebMCP bridge could not be started.',
      );
    } finally {
      setBusy(false);
    }
  };

  const copyInstructions = async (): Promise<void> => {
    setCopyNote(null);
    try {
      if (
        typeof navigator === 'undefined' ||
        !navigator.clipboard ||
        typeof navigator.clipboard.writeText !== 'function'
      ) {
        throw new Error('clipboard unavailable');
      }
      await navigator.clipboard.writeText(prompt);
      setCopyNote('Copied instructions to the clipboard.');
      return;
    } catch {
      const node = promptRef.current;
      if (node && typeof node.focus === 'function') node.focus();
      if (node && typeof window !== 'undefined' && typeof window.getSelection === 'function') {
        try {
          const selection = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(node);
          selection?.removeAllRanges();
          selection?.addRange(range);
          setCopyNote('Clipboard unavailable — the instructions are selected. Press Ctrl/Cmd+C to copy.');
          return;
        } catch {
          // Fall through to the plain inline message.
        }
      }
      setCopyNote('Clipboard unavailable. Select the instructions above and copy them manually.');
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setCopyNote(null);
          setError(null);
          refreshRuntime();
        }
      }}
    >
      <DialogTrigger
        className="shell-tool shell-agent-trigger motion-press"
        aria-label="Connect AI Agent"
        title="Connect AI Agent"
      >
        <Icon name="agent" size={16} />
        <span className="shell-tool-label">AI Agent</span>
      </DialogTrigger>
      <DialogBackdrop className="agent-dialog-backdrop" />
      <DialogContent className="agent-dialog">
        <div className="agent-dialog-head">
          <DialogTitle className="agent-dialog-title">Connect AI Agent</DialogTitle>
          <DialogClose className="agent-dialog-close" aria-label="Close">
            ×
          </DialogClose>
        </div>
        <DialogDescription className="agent-dialog-desc">
          Let an external agent read and update this dashboard through WebMCP. The
          bridge is off by default: nothing loads or connects until you enable it.
        </DialogDescription>

        <div className="agent-dialog-status-row">
          <span className="agent-dialog-label">Browser WebMCP bridge</span>
          <span
            className="agent-dialog-status"
            data-status={status.kind}
            role="status"
            aria-live="polite"
          >
            {status.label}
          </span>
        </div>

        <label className="agent-dialog-toggle">
          <span className="agent-dialog-toggle-copy">
            <span className="agent-dialog-toggle-label">
              Enable browser WebMCP bridge
            </span>
            <span className="agent-dialog-toggle-hint">
              Loads the self-hosted polyfill and local relay widget on this page
              only while enabled.
            </span>
          </span>
          <Switch
            aria-label="Enable browser WebMCP bridge"
            checked={enabled}
            disabled={busy || mode === 'file-blocked'}
            onCheckedChange={(next) => void toggle(next)}
          >
            <SwitchThumb />
          </Switch>
        </label>

        {error ? (
          <p className="agent-dialog-error" role="alert">
            {error}
          </p>
        ) : null}

        <div className="agent-dialog-prompt-head">
          <span className="agent-dialog-label">Setup instructions for your agent</span>
          <button
            type="button"
            className="agent-dialog-copy motion-press"
            onClick={() => void copyInstructions()}
          >
            Copy instructions
          </button>
        </div>

        <pre
          ref={promptRef}
          className="agent-dialog-prompt"
          tabIndex={0}
          aria-label="Agent setup instructions"
        >
          {prompt}
        </pre>

        {copyNote ? (
          <p className="agent-dialog-copy-note" role="status">
            {copyNote}
          </p>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

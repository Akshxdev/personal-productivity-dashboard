import { useEffect, useRef, useState } from 'react';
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
 * registers the 34 worker tools and mounts the hidden same-origin relay
 * iframe; disabling removes the iframe and aborts tool registration. The
 * setup prompt is plain text a person can paste into any MCP harness.
 */

export function buildAgentSetupPrompt(origin: string): string {
  const base = origin.replace(/\/+$/, '');
  return `Connect an MCP-capable agent to PPBoard at ${base}.

1. Add this stdio MCP server to your agent's MCP configuration:

{
  "mcpServers": {
    "productivity-dashboard": {
      "command": "npx",
      "args": ["-y", "@mcp-b/webmcp-local-relay@latest"]
    }
  }
}

2. Keep this dashboard tab open in the browser. The relay listens on WebSocket port ${WEBMCP_RELAY_PORT} (ws://127.0.0.1:${WEBMCP_RELAY_PORT}) and bridges to the active tab. A background tab works; a closed tab cannot be reached. In the dashboard, open "Connect AI Agent" and turn on "Allow AI agent access".

3. The agent can autonomously use 34 domain tools covering the schedule and blocks, sessions and urgent tasks, backlog, habits, ideas, notes and the activity log. Destructive tools (remove_block, drop_backlog_item, retire_habit, drop_idea, delete_note) execute without a confirmation prompt; wiping or importing the whole record and sealing a day remain human-only.

4. Every write the agent makes is tagged actor: 'agent' in its event payload and marked with an "agent" badge in the Activity Log (query_log includes actor too). Use query_log to verify what happened.`;
}

export function buildAgentLlmsCommand(origin: string): string {
  const base = origin.replace(/\/+$/, '');
  return `Set up PPBoard — ${base}/llms.txt`;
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
): { kind: StatusKind; label: string; hint: string } {
  if (mode === 'file-blocked') {
    return {
      kind: 'blocked',
      label: 'Unavailable on file://',
      hint: 'Open the dashboard over http(s) to connect an AI agent.',
    };
  }
  const native = mode === 'native' && bridgeMode !== 'polyfill';
  if (native) {
    if (enabled) {
      return {
        kind: 'native',
        label: 'WebMCP · Active (Browser AI + Relay)',
        hint: 'Ready for browser-native and external AI agents (works in the background until closed).',
      };
    }
    return {
      kind: 'off',
      label: 'WebMCP · Off (Browser AI detected)',
      hint: 'Turn on to let browser-native and external AI agents use this tab.',
    };
  }
  if (enabled) {
    return {
      kind: 'relay',
      label: 'WebMCP bridge · Active',
      hint: 'Ready for external and browser-native AI agents (works in the background until closed).',
    };
  }
  return {
    kind: 'off',
    label: 'WebMCP bridge · Off',
    hint: 'Turn on to let external and browser-native AI agents use this tab.',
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
  const [confirmOffOpen, setConfirmOffOpen] = useState(false);
  const [mode, setMode] = useState<WebMcpMode>(() => detectWebMcpMode());
  const [bridgeMode, setBridgeMode] = useState<'native' | 'polyfill' | null>(() =>
    getWebMcpBridgeMode(),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copyNote, setCopyNote] = useState<string | null>(null);
  const [copied, setCopied] = useState<'command' | 'prompt' | null>(null);
  const [fallbackOpen, setFallbackOpen] = useState(false);
  const fallbackRef = useRef<HTMLTextAreaElement | null>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const promptOrigin = origin ?? pageOrigin();
  const prompt = buildAgentSetupPrompt(promptOrigin);
  const llmsCommand = buildAgentLlmsCommand(promptOrigin);
  const status = statusFor(enabled, mode, bridgeMode);

  useEffect(() => {
    if (!fallbackOpen) return;
    const node = fallbackRef.current;
    if (!node) return;
    if (typeof node.focus === 'function') node.focus();
    if (typeof node.select === 'function') node.select();
  }, [fallbackOpen]);

  useEffect(
    () => () => {
      if (copyTimer.current) clearTimeout(copyTimer.current);
    },
    [],
  );

  const refreshRuntime = (): void => {
    setMode(detectWebMcpMode());
    setBridgeMode(getWebMcpBridgeMode());
  };

  const disableBridge = (): void => {
    writeWebMcpOptIn(false, storage);
    disableWebMcpBridge();
    setEnabled(false);
    setConfirmOffOpen(false);
    refreshRuntime();
  };

  const toggle = async (next: boolean): Promise<void> => {
    if (busy) return;
    setError(null);
    if (!next) {
      if (enabled) {
        setConfirmOffOpen(true);
        return;
      }
      disableBridge();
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

  const copyText = async (
    text: string,
    kind: 'command' | 'prompt',
  ): Promise<void> => {
    setCopyNote(null);
    setFallbackOpen(false);
    if (copyTimer.current) {
      clearTimeout(copyTimer.current);
      copyTimer.current = null;
    }
    try {
      if (
        typeof navigator === 'undefined' ||
        !navigator.clipboard ||
        typeof navigator.clipboard.writeText !== 'function'
      ) {
        throw new Error('clipboard unavailable');
      }
      await navigator.clipboard.writeText(text);
      setCopied(kind);
      setCopyNote(
        kind === 'command'
          ? 'Command copied — paste it to your agent.'
          : 'Full prompt copied — paste it into your agent.',
      );
      copyTimer.current = setTimeout(() => setCopied(null), 2000);
      return;
    } catch {
      setCopied(null);
      setFallbackOpen(true);
      setCopyNote('Clipboard unavailable — select and copy the instructions below.');
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setCopyNote(null);
          setCopied(null);
          setFallbackOpen(false);
          setError(null);
          refreshRuntime();
        }
      }}
    >
      <DialogTrigger
        className="shell-tool shell-agent-trigger motion-press"
        aria-label="Connect AI Agent"
        title="Connect AI Agent"
        data-status={status.kind}
      >
        <Icon name="agent" size={16} />
        <span className="shell-tool-label">AI Agent</span>
        <span className="shell-agent-dot" aria-hidden="true" />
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
          Let an AI assistant read and schedule blocks directly on this tab.
        </DialogDescription>

        <label className="agent-dialog-toggle" data-status={status.kind}>
          <span className="agent-dialog-toggle-copy">
            <span
              className="agent-dialog-toggle-label"
              role="status"
              aria-live="polite"
            >
              {status.label}
            </span>
            <span className="agent-dialog-toggle-hint">{status.hint}</span>
          </span>
          <Switch
            aria-label="Allow AI agent access"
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

        <div className="agent-dialog-command">
          <p className="agent-dialog-command-label">
            <Icon name="agent" size={16} className="agent-dialog-command-icon" />
            <span>Connect an external AI agent</span>
          </p>
          <div className="agent-dialog-command-box">
            <code className="agent-dialog-command-text">{llmsCommand}</code>
            <button
              type="button"
              className="agent-dialog-copy"
              aria-label="Copy the command for your agent"
              data-copied={copied === 'command' ? 'true' : 'false'}
              onClick={() => void copyText(llmsCommand, 'command')}
            >
              {copied === 'command' ? 'Copied ✓' : 'Copy'}
            </button>
          </div>
          <button
            type="button"
            className="agent-dialog-copy-full"
            onClick={() => void copyText(prompt, 'prompt')}
          >
            Copy full offline prompt
          </button>
          {copyNote ? (
            <p className="agent-dialog-copy-note" role="status">
              {copyNote}
            </p>
          ) : null}
          {fallbackOpen ? (
            <textarea
              ref={fallbackRef}
              className="agent-dialog-fallback"
              readOnly
              rows={8}
              value={prompt}
              aria-label="Agent setup instructions"
            />
          ) : null}
        </div>
      </DialogContent>
      <DisableBridgeConfirmDialog
        open={confirmOffOpen}
        onOpenChange={setConfirmOffOpen}
        onConfirm={disableBridge}
      />
    </Dialog>
  );
}

export function DisableBridgeConfirmDialog({
  open,
  onOpenChange,
  onConfirm,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onConfirm: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogBackdrop className="agent-dialog-backdrop agent-confirm-backdrop" />
      <DialogContent
        className="agent-dialog agent-confirm-dialog"
        initialFocus="#agent-disable-cancel"
      >
        <DialogTitle className="agent-dialog-title">Turn off WebMCP bridge?</DialogTitle>
        <DialogDescription className="agent-dialog-desc">
          Connected AI agents will lose access to PPBoard tools through both the local relay and browser-native WebMCP until you turn it back on.
        </DialogDescription>
        <div className="agent-confirm-actions">
          <DialogClose id="agent-disable-cancel" className="agent-confirm-cancel">
            Cancel
          </DialogClose>
          <button type="button" className="agent-confirm-stop" onClick={onConfirm}>
            Turn off bridge
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

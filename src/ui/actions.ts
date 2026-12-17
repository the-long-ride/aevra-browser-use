import { codeModeTabId, type CodeModeTabs } from '../daemon/code-mode-tabs.js';
import { readConfigLenient, updateConfig } from '../config.js';
import type { Paths } from '../paths.js';
import type { AdminHooks } from '../daemon/mcp-http.js';
import type { SettingsActions } from './server.js';
import { HttpError } from '../daemon/http-util.js';
import { manageBrowserAgent } from '../agent-command.js';
import { parseAgentCommand } from '../../shared/aevra/packages/agent-integration/src/command.js';
import { VERSION } from '../version.js';

export function settingsActions(
  paths: Paths,
  admin: AdminHooks,
  status: () => unknown,
  home?: string,
  codeModeTabs?: CodeModeTabs,
): SettingsActions {
  return {
    async snapshot() {
      // Lenient, so the page that can repair a broken or colliding file still opens.
      const { config, problem } = readConfigLenient(paths.stateDir);
      const restartRequired =
        config.effective.pairPort !== paths.ports.pair ||
        config.effective.mcpPort !== paths.ports.mcp ||
        config.effective.wsPort !== paths.ports.ws ||
        config.effective.codeMode !== Boolean(paths.codeMode);
      const agents = await manageBrowserAgent(
        { operation: 'status', target: 'all', transport: 'stdio', dryRun: false },
        paths,
        home,
      );
      const recipient = codeModeTabs?.recipient();
      const currentStatus = await status();
      return {
        version: VERSION,
        config: { ...config, restartRequired, ...(problem ? { problem } : {}) },
        ports: paths.ports,
        status: currentStatus,
        codeMode:
          !problem && config.effective.codeMode && codeModeTabs
            ? {
                approvedTabs: codeModeTabs.list(),
                recipient: recipient?.id === codeModeTabs.recipient()?.id ? recipient : null,
              }
            : null,
        pairings: admin.listPairings(),
        agents: agents.registrations,
      };
    },
    async mutate(input) {
      const value = input as {
        action?: string;
        settings?: Record<string, unknown>;
        id?: string;
        recipient?: string;
        challenge?: string;
        operation?: string;
        target?: string;
        transport?: string;
        url?: string;
      } | null;
      if (value?.action === 'agent') {
        const args = [String(value.operation), String(value.target)];
        if (value.operation === 'install') args.push('--transport', String(value.transport));
        try {
          return await manageBrowserAgent(parseAgentCommand(args), paths, home);
        } catch (error) {
          throw new HttpError(400, 'AGENT_ACTION_FAILED', (error as Error).message);
        }
      }
      if (
        value?.action === 'code-mode-prepare' ||
        value?.action === 'code-mode-approve' ||
        value?.action === 'code-mode-revoke'
      ) {
        const live = readConfigLenient(paths.stateDir);
        if (
          !codeModeTabs ||
          !codeModeTabId(value.id) ||
          live.problem ||
          !live.config.effective.codeMode
        )
          throw new HttpError(
            400,
            'CODE_MODE_TAB_INVALID',
            'Code Mode is off or the tab is invalid',
          );
        if (value.action === 'code-mode-revoke') {
          codeModeTabs.revoke(value.id);
          return { ok: true };
        }
        if (typeof value.url !== 'string' || typeof value.recipient !== 'string')
          throw new HttpError(
            400,
            'CODE_MODE_TAB_INVALID',
            'Refresh the tab list before approving',
          );
        try {
          if (value.action === 'code-mode-prepare')
            return { challenge: await codeModeTabs.prepare(value.id, value.url, value.recipient) };
          if (typeof value.challenge !== 'string')
            throw new Error('Confirm the current document first.');
          await codeModeTabs.approve(value.id, value.url, value.recipient, value.challenge);
          return { ok: true };
        } catch (error) {
          throw new HttpError(400, 'CODE_MODE_TAB_INVALID', (error as Error).message);
        }
      }
      if (value?.action === 'pair') return admin.createPairingCode();
      if (value?.action === 'unpair' && typeof value.id === 'string') return admin.revoke(value.id);
      if (value?.action === 'config' && value.settings && typeof value.settings === 'object') {
        try {
          const updated = updateConfig(paths.stateDir, value.settings);
          if (!updated.effective.codeMode) codeModeTabs?.clear();
          return updated;
        } catch (error) {
          throw new HttpError(400, 'CONFIG_INVALID', (error as Error).message);
        }
      }
      throw new HttpError(400, 'ACTION_INVALID', 'Unsupported settings action');
    },
  };
}

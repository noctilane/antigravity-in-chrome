import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function getDefaultSessionStatePath({ env = process.env, homeDir = os.homedir() } = {}) {
  const pluginData = env?.PLUGIN_DATA?.trim();
  if (pluginData) {
    return path.join(pluginData, 'active-browser-state.json');
  }
  return path.join(homeDir, '.antigravity-in-chrome', 'active-browser-state.json');
}

/**
 * Every MCP server process keeps its own marker next to the base path
 * (`active-browser-state.<pid>.json`), so two agent windows never overwrite or delete each
 * other's state.
 */
export function sessionStatePathForPid(basePath, pid) {
  const ext = path.extname(basePath) || '.json';
  const stem = ext && basePath.endsWith(ext) ? basePath.slice(0, -ext.length) : basePath;
  return `${stem}.${pid}${ext}`;
}

/** Marker files of all server processes that share `basePath` (plus a legacy single file). */
export function listSessionStateFiles(basePath) {
  const dir = path.dirname(basePath);
  const ext = path.extname(basePath) || '.json';
  const stem = path.basename(basePath, ext);
  const files = [];
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return files;
  }
  for (const name of names) {
    if (name === `${stem}${ext}`) {
      files.push(path.join(dir, name));
    } else if (name.startsWith(`${stem}.`) && name.endsWith(ext) && /^\d+$/.test(name.slice(stem.length + 1, -ext.length))) {
      files.push(path.join(dir, name));
    }
  }
  return files.sort();
}

const DEMO_NOT_RECORDING_RE = /no active demo recording/i;
const TAB_GONE_RE = /tab \d+ does not exist|no tab with id/i;

export class SessionStateTracker {
  constructor({ stateFilePath, persist = false, pid = process.pid, now = () => Date.now() } = {}) {
    this.baseStateFilePath = stateFilePath || getDefaultSessionStatePath();
    this.stateFilePath = sessionStatePathForPid(this.baseStateFilePath, pid);
    this.persist = Boolean(persist || stateFilePath);
    this.pid = pid;
    this._now = now;
    this._emulatedTabs = new Set();
    this._gifRecordingTabs = new Set();
    this._demoRecordingActive = false;
  }

  _dropTab(tabId) {
    if (!Number.isFinite(tabId)) return false;
    const a = this._emulatedTabs.delete(tabId);
    const b = this._gifRecordingTabs.delete(tabId);
    return a || b;
  }

  /**
   * A failed call still tells us about the browser: a demo the user already stopped, or a tab
   * that is gone, must not keep the Stop guard asking for cleanup that can no longer happen.
   */
  recordToolFailure(toolName, args = {}, error) {
    const message = String(error?.message || error || '');
    let changed = false;
    if (toolName === 'demo_recorder' && DEMO_NOT_RECORDING_RE.test(message) && this._demoRecordingActive) {
      this._demoRecordingActive = false;
      changed = true;
    }
    if (TAB_GONE_RE.test(message)) {
      changed = this._dropTab(Number(args?.tabId)) || changed;
    }
    if (changed) this._flush();
  }

  recordToolResult(toolName, args = {}, rawResult) {
    let changed = false;

    // What the extension reports wins over what the arguments imply (recordings can be started
    // and stopped from the side panel too).
    // Only ever downward: a recording the user started from the side panel is not this agent's
    // to clean up, so `recording: true` from a status call does not create a marker.
    if (toolName === 'demo_recorder' && rawResult?.recording === false) {
      if (this._demoRecordingActive) {
        this._demoRecordingActive = false;
        this._flush();
      }
      return;
    }
    if (toolName === 'tabs_close') {
      if (this._dropTab(Number(args.tabId))) this._flush();
      return;
    }
    if (toolName === 'tabs_context' && Array.isArray(rawResult?.tabs)) {
      const live = new Set(rawResult.tabs.map((t) => Number(t?.tabId)));
      for (const tabId of [...this._emulatedTabs, ...this._gifRecordingTabs]) {
        if (!live.has(tabId)) changed = this._dropTab(tabId) || changed;
      }
      if (changed) this._flush();
      return;
    }

    if (toolName === 'emulate') {
      const tabId = Number(args.tabId);
      if (args.reset === true) {
        if (Number.isFinite(tabId)) {
          changed = this._emulatedTabs.delete(tabId);
        } else if (this._emulatedTabs.size > 0) {
          this._emulatedTabs.clear();
          changed = true;
        }
      } else if (Number.isFinite(tabId)) {
        if (!this._emulatedTabs.has(tabId)) {
          this._emulatedTabs.add(tabId);
          changed = true;
        }
      }
    } else if (toolName === 'gif_creator') {
      const tabId = Number(args.tabId);
      if (args.action === 'start_recording' && Number.isFinite(tabId)) {
        if (!this._gifRecordingTabs.has(tabId)) {
          this._gifRecordingTabs.add(tabId);
          changed = true;
        }
      } else if ((args.action === 'stop_recording' || args.action === 'clear') && Number.isFinite(tabId)) {
        changed = this._gifRecordingTabs.delete(tabId);
      }
    } else if (toolName === 'demo_recorder') {
      if (args.action === 'start') {
        if (!this._demoRecordingActive) {
          this._demoRecordingActive = true;
          changed = true;
        }
      } else if (args.action === 'stop' || args.action === 'cancel' || args.action === 'clear') {
        if (this._demoRecordingActive) {
          this._demoRecordingActive = false;
          changed = true;
        }
      }
    }

    if (changed) {
      this._flush();
    }
  }

  getSnapshot() {
    return {
      pid: this.pid,
      updatedAt: new Date(this._now()).toISOString(),
      emulatedTabs: [...this._emulatedTabs].sort((a, b) => a - b),
      gifRecordingTabs: [...this._gifRecordingTabs].sort((a, b) => a - b),
      demoRecordingActive: this._demoRecordingActive,
    };
  }

  hasActiveState() {
    return (
      this._emulatedTabs.size > 0 ||
      this._gifRecordingTabs.size > 0 ||
      this._demoRecordingActive
    );
  }

  _flush() {
    if (!this.persist) return;
    try {
      if (!this.hasActiveState()) {
        fs.rmSync(this.stateFilePath, { force: true });
        return;
      }
      fs.mkdirSync(path.dirname(this.stateFilePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(this.stateFilePath, JSON.stringify(this.getSnapshot(), null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
    } catch {
      // Never break tool execution on marker I/O failure.
    }
  }

  clear() {
    this._emulatedTabs.clear();
    this._gifRecordingTabs.clear();
    this._demoRecordingActive = false;
    if (!this.persist) return;
    try {
      fs.rmSync(this.stateFilePath, { force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
}

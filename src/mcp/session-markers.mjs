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

export class SessionStateTracker {
  constructor({ stateFilePath, persist = false, pid = process.pid, now = () => Date.now() } = {}) {
    this.stateFilePath = stateFilePath || getDefaultSessionStatePath();
    this.persist = Boolean(persist || stateFilePath);
    this.pid = pid;
    this._now = now;
    this._emulatedTabs = new Set();
    this._gifRecordingTabs = new Set();
    this._demoRecordingActive = false;
  }

  recordToolResult(toolName, args = {}) {
    let changed = false;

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

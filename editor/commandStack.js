/**
 * Undo / Redo Command Stack for RDK.PG Editor mode.
 * Tracks reversible mutations and dirty state without modifying source disc files in place.
 */

export class EditorCommandStack {
  constructor(maxDepth = 100) {
    this.maxDepth = maxDepth;
    this.undoStack = [];
    this.redoStack = [];
    this.savedCursor = 0;
    this.cursor = 0;
    this.listeners = new Set();
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  _emit() {
    const snap = this.getState();
    for (const fn of this.listeners) {
      try { fn(snap); } catch { /* ignore */ }
    }
  }

  getState() {
    return {
      canUndo: this.undoStack.length > 0,
      canRedo: this.redoStack.length > 0,
      dirty: this.cursor !== this.savedCursor,
      undoCount: this.undoStack.length,
      redoCount: this.redoStack.length,
      lastLabel: this.undoStack.length ? this.undoStack[this.undoStack.length - 1].label : '',
    };
  }

  execute(command) {
    // command: { label, do(), undo() }
    if (!command || typeof command.do !== 'function' || typeof command.undo !== 'function') {
      throw new Error('Invalid editor command');
    }
    command.do();
    this.undoStack.push(command);
    if (this.undoStack.length > this.maxDepth) {
      this.undoStack.shift();
      this.savedCursor = Math.max(-1, this.savedCursor - 1);
    }
    this.redoStack.length = 0;
    this.cursor++;
    this._emit();
  }

  undo() {
    const cmd = this.undoStack.pop();
    if (!cmd) return false;
    cmd.undo();
    this.redoStack.push(cmd);
    this.cursor--;
    this._emit();
    return true;
  }

  redo() {
    const cmd = this.redoStack.pop();
    if (!cmd) return false;
    cmd.do();
    this.undoStack.push(cmd);
    this.cursor++;
    this._emit();
    return true;
  }

  markSaved() {
    this.savedCursor = this.cursor;
    this._emit();
  }

  clear() {
    this.undoStack.length = 0;
    this.redoStack.length = 0;
    this.cursor = 0;
    this.savedCursor = 0;
    this._emit();
  }
}

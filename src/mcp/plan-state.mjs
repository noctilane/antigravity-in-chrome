const VALID_STEP_STATUSES = new Set(['pending', 'in_progress', 'completed', 'blocked', 'skipped']);

function normalizeStep(item, index) {
  if (typeof item === 'string') {
    const title = item.trim();
    if (!title) {
      throw new Error(`Invalid plan step at index ${index}: step title must be non-empty`);
    }
    return {
      id: `step_${index + 1}`,
      title,
      status: 'pending',
    };
  }
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new Error(`Invalid plan step at index ${index}: expected string or { id, title, status } object`);
  }
  const title = typeof item.title === 'string' ? item.title.trim() : '';
  if (!title) {
    throw new Error(`Invalid plan step at index ${index}: title must be a non-empty string`);
  }
  const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `step_${index + 1}`;
  const status = item.status === undefined ? 'pending' : String(item.status);
  if (!VALID_STEP_STATUSES.has(status)) {
    throw new Error(
      `Invalid status "${status}" for plan step "${id}": expected one of ${[...VALID_STEP_STATUSES].join(', ')}`,
    );
  }
  return { id, title, status };
}

export class PlanState {
  constructor() {
    this._state = {
      title: null,
      steps: [],
      currentStep: null,
      notes: null,
      updatedAt: null,
    };
  }

  update({ title, steps, currentStep, notes } = {}) {
    if (title !== undefined) {
      this._state.title = title === null ? null : String(title);
    }
    if (steps !== undefined) {
      if (!Array.isArray(steps)) {
        throw new Error('Plan steps must be an array');
      }
      this._state.steps = steps.map((item, index) => normalizeStep(item, index));
    }
    if (currentStep !== undefined) {
      this._state.currentStep = currentStep === null ? null : currentStep;
    }
    if (notes !== undefined) {
      this._state.notes = notes === null ? null : String(notes);
    }
    this._state.updatedAt = new Date().toISOString();
    return this.get();
  }

  get() {
    return {
      title: this._state.title,
      steps: this._state.steps.map((s) => ({ ...s })),
      currentStep: this._state.currentStep,
      notes: this._state.notes,
      updatedAt: this._state.updatedAt,
    };
  }
}

import { failure } from './policy.mjs';

export class Prewarm {
  #slot;
  #unsafe = false;
  #onUnsafe;
  #ttlMs;

  constructor({onUnsafe, ttlMs = 90_000} = {}) {
    this.#onUnsafe = onUnsafe;
    this.#ttlMs = ttlMs;
  }

  start(requestId, choice, makeClient) {
    this.#expire();
    const current = this.#slot;
    if (current && current.requestId === requestId && !this.matches(requestId, choice)) {
      void this.#dispose(current);
    }
    if (current || this.#unsafe) return this.status();

    const {promise: opened, resolve, reject} = Promise.withResolvers();
    // An unclaimed start may fail without any caller waiting for its result.
    void opened.catch(() => {});
    const slot = {
      requestId, model: choice.model, effort: choice.effort, startedAt: Date.now(),
      state: 'opening', makeClient, opened, resolve, reject,
    };
    this.#slot = slot;
    slot.timer = setTimeout(() => void this.#dispose(slot), this.#ttlMs);
    slot.timer.unref();
    queueMicrotask(() => this.#open(slot));
    return this.status();
  }

  #open(slot) {
    if (slot.state !== 'opening' || slot.opening) return;
    slot.opening = true;
    try {
      slot.client = slot.makeClient();
      Promise.resolve(slot.client.open()).then(session => {
        if (slot.state === 'opening') slot.state = 'ready';
        slot.resolve(session);
      }, error => this.#failed(slot, error));
    } catch (error) {
      this.#failed(slot, error);
    }
  }

  #failed(slot, error) {
    slot.reject(error);
    if (this.#slot === slot) void this.#dispose(slot);
  }

  #expire() {
    const slot = this.#slot;
    if (slot && Date.now() - slot.startedAt >= this.#ttlMs) void this.#dispose(slot);
  }

  matches(requestId, choice) {
    this.#expire();
    const slot = this.#slot;
    return !!slot && slot.state !== 'closing' && slot.requestId === requestId &&
      slot.model === choice?.model && slot.effort === choice?.effort;
  }

  take(requestId, choice) {
    this.#expire();
    const slot = this.#slot;
    if (!slot || slot.state === 'closing' || slot.requestId !== requestId) return null;
    if (!this.matches(requestId, choice) || (slot.state === 'ready' && slot.client.usable === false)) {
      void this.#dispose(slot);
      return null;
    }
    this.#open(slot);
    if (slot.state === 'closing') return null;

    clearTimeout(slot.timer);
    this.#slot = undefined;
    // Once transferred, the task owns the opening result and all cleanup.
    return {client: slot.client, opened: slot.opened, startedAt: slot.startedAt};
  }

  #dispose(slot) {
    if (slot.cleaning) return slot.cleaning;
    slot.state = 'closing';
    clearTimeout(slot.timer);
    slot.reject(failure('CLOSED'));
    slot.cleaning = Promise.resolve().then(async () => {
      let confirmed = true;
      try {
        if (slot.client) confirmed = await slot.client.close() === true;
      } catch {
        confirmed = false;
      }
      this.#slot = undefined;
      this.#unsafe = !confirmed;
      if (!confirmed) void Promise.resolve().then(() => this.#onUnsafe?.()).catch(() => {});
      return confirmed;
    });
    return slot.cleaning;
  }

  close() {
    return this.#slot ? this.#dispose(this.#slot) : Promise.resolve(!this.#unsafe);
  }

  busy() {
    this.#expire();
    return !!this.#slot || this.#unsafe;
  }

  status() {
    return {state: this.#slot?.state ?? (this.#unsafe ? 'unsafe' : 'idle')};
  }
}

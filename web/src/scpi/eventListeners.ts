/** The listeners of a stand-in for the browser's WebSocket (a WebSocketLike), by event type. */
export class EventListeners {
  readonly #byType = new Map<string, ((event: never) => void)[]>();

  /** Adds `listener` for events of `type`, as `addEventListener` does. */
  add(type: string, listener: (event: never) => void): void {
    this.#byType.set(type, [...(this.#byType.get(type) ?? []), listener]);
  }

  /** Calls every listener for `type` with `event`, in the order they were added. */
  emit(type: string, event: object): void {
    for (const listener of this.#byType.get(type) ?? []) {
      (listener as (e: object) => void)(event);
    }
  }
}

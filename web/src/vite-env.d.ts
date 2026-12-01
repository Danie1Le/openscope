/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** "1" builds the demo page, which runs a Simulated engine (#103, ADR 0005). */
  readonly VITE_DEMO?: string;
}

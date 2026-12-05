/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_APPLICATION_SERVICE_URL?: string;
  readonly VITE_EXAMINATION_SERVICE_URL?: string;
  readonly VITE_EVALUATION_SERVICE_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

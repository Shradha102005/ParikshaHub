declare module 'pngjs' {
  import type { Readable } from 'node:stream';

  export interface PNGOptions {
    width?: number;
    height?: number;
    fill?: boolean;
    colorType?: number;
    bgColor?: { red: number; green: number; blue: number; alpha?: number };
  }

  export class PNG extends Readable {
    public width: number;
    public height: number;
    public data: Buffer;

    constructor(options?: PNGOptions);

    public static sync: {
      read(buffer: Buffer): PNG;
      write(png: PNG): Buffer;
    };
  }
}

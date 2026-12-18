declare module 'bwip-js' {
  export interface ToCanvasOptions {
    bcid: string;
    text: string;
    scale?: number;
    padding?: number;
    [key: string]: unknown;
  }
  const bwipjs: {
    toCanvas(canvas: HTMLCanvasElement, options: ToCanvasOptions): HTMLCanvasElement;
  };
  export default bwipjs;
}

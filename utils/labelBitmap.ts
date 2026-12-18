import { LabelElement, LabelTemplate, Product } from '../types';

export interface RenderedBitmapPayload {
  xDots: number;
  yDots: number;
  widthBytes: number;
  heightDots: number;
  dataBase64: string;
}

export function mmToDots(mm: number, dpi: 203 | 300): number {
  const dotsPerMm = dpi === 203 ? 8 : 11.811;
  return Math.max(0, Math.round(mm * dotsPerMm));
}

export function resolveElementText(
  el: LabelElement,
  product?: Product,
  productionDateStr?: string
): string {
  switch (el.type) {
    case 'productName':
      return product ? product.name : 'Продукция';
    case 'gtin':
      return product ? `GTIN: ${product.gtin}` : 'GTIN: 04600000000000';
    case 'productionDate':
      return productionDateStr ? `Дата: ${productionDateStr}` : `Дата: ${new Date().toISOString().slice(0, 10)}`;
    case 'customText':
      return el.text || '';
    default:
      return '';
  }
}

/**
 * Renders a text element onto an offscreen Canvas at the target printer DPI
 * and packs it into 1-bit monochrome TSPL BITMAP bytes (0 = black dot, 1 = white).
 */
export function renderTextElementToTsplBitmap(
  text: string,
  el: LabelElement,
  dpi: 203 | 300,
  offsetXMm = 0,
  offsetYMm = 0
): RenderedBitmapPayload | null {
  if (!text.trim()) return null;

  const widthDots = Math.max(16, mmToDots(el.widthMm || 25, dpi));
  const heightDots = Math.max(16, mmToDots(el.heightMm || 8, dpi));
  const widthBytes = Math.ceil(widthDots / 8);
  const alignedWidth = widthBytes * 8;

  const canvas = document.createElement('canvas');
  canvas.width = alignedWidth;
  canvas.height = heightDots;

  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, alignedWidth, heightDots);

  const fontPx = Math.max(10, Math.round(((el.fontSizePt || 8) * dpi) / 72));
  ctx.fillStyle = '#000000';
  ctx.font = `${el.bold ? 'bold ' : ''}${fontPx}px Arial, "Segoe UI", sans-serif`;
  ctx.textBaseline = 'top';

  // Word-wrap inside element width
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let current = '';
  for (const w of words) {
    const candidate = current ? `${current} ${w}` : w;
    if (ctx.measureText(candidate).width <= widthDots || !current) {
      current = candidate;
    } else {
      lines.push(current);
      current = w;
    }
  }
  if (current) lines.push(current);

  const lineHeight = Math.round(fontPx * 1.18);
  lines.forEach((line, idx) => {
    const y = idx * lineHeight;
    if (y + fontPx <= heightDots + 4) {
      ctx.fillText(line, 0, y);
    }
  });

  const imgData = ctx.getImageData(0, 0, alignedWidth, heightDots).data;
  const out = new Uint8Array(widthBytes * heightDots);

  for (let y = 0; y < heightDots; y++) {
    for (let bx = 0; bx < widthBytes; bx++) {
      let byteVal = 0;
      for (let bit = 0; bit < 8; bit++) {
        const x = bx * 8 + bit;
        const idx = (y * alignedWidth + x) * 4;
        const lum = imgData[idx] * 0.299 + imgData[idx + 1] * 0.587 + imgData[idx + 2] * 0.114;
        // TSPL BITMAP: 0 = print black dot, 1 = white/empty
        if (lum >= 160) {
          byteVal |= 1 << (7 - bit);
        }
      }
      out[y * widthBytes + bx] = byteVal;
    }
  }

  let binary = '';
  for (let i = 0; i < out.length; i++) {
    binary += String.fromCharCode(out[i]);
  }

  return {
    xDots: mmToDots(el.xMm + offsetXMm, dpi),
    yDots: mmToDots(el.yMm + offsetYMm, dpi),
    widthBytes,
    heightDots,
    dataBase64: btoa(binary)
  };
}

export function buildStaticBitmapsForTemplate(
  template: LabelTemplate,
  product?: Product,
  productionDateStr?: string
): RenderedBitmapPayload[] {
  const bitmaps: RenderedBitmapPayload[] = [];
  const offX = Number(template.offsetXMm || 0);
  const offY = Number(template.offsetYMm || 0);
  for (const el of template.elements) {
    if (!el.visible) continue;
    if (el.type === 'datamatrix' || el.type === 'codeText') continue;
    const text = resolveElementText(el, product, productionDateStr);
    const bmp = renderTextElementToTsplBitmap(text, el, template.dpi, offX, offY);
    if (bmp) bitmaps.push(bmp);
  }
  return bitmaps;
}

// Cuts the person out of a photo, on this PC, for the Poster lyric style.
//
// Uses MediaPipe's selfie segmentation model (about 250 KB, plus its 5.7 MB
// WebAssembly engine), served from public/mediapipe/ so nothing is downloaded
// at run time. The model gives a soft mask of where the person is; we sharpen
// its edge a little, keep only the person's pixels and crop to them, so the
// result is a transparent picture of the artist that text can sit behind.
//
// Anything that goes wrong (no WebGL, no person in the photo, a photo that is
// all person) returns null, and the Poster style uses the song's cover instead.

/** Where the MediaPipe files are served from (copied from node_modules/@mediapipe/selfie_segmentation). */
const BASE = "/mediapipe/";
/** Give up on one photo after this long (ms). */
const TIMEOUT_MS = 10000;
/** The person must cover between these shares of the photo to count. */
const MIN_SHARE = 0.06;
const MAX_SHARE = 0.9;

export interface Cutout {
  /** Object URL of a WebP with transparency, cropped to the person. */
  src: string;
  width: number;
  height: number;
}

interface SegResults {
  segmentationMask: CanvasImageSource;
}

interface Segmenter {
  setOptions(o: { modelSelection: number; selfieMode: boolean }): void;
  onResults(cb: (r: SegResults) => void): void;
  initialize(): Promise<void>;
  send(input: { image: HTMLImageElement }): Promise<void>;
}

type SegmenterClass = new (config: { locateFile: (file: string) => string }) => Segmenter;

let loading: Promise<Segmenter | null> | null = null;
/** One photo at a time through the model. */
let queue: Promise<unknown> = Promise.resolve();

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[data-mp="${src}"]`);
    if (existing) {
      if (existing.dataset.ready === "1") resolve();
      else existing.addEventListener("load", () => resolve(), { once: true });
      return;
    }
    const s = document.createElement("script");
    s.src = src;
    s.async = true;
    s.dataset.mp = src;
    s.onload = () => {
      s.dataset.ready = "1";
      resolve();
    };
    s.onerror = () => reject(new Error(`could not load ${src}`));
    document.head.appendChild(s);
  });
}

function segmenter(): Promise<Segmenter | null> {
  if (!loading) {
    loading = (async () => {
      try {
        await loadScript(`${BASE}selfie_segmentation.js`);
        const Seg = (window as unknown as { SelfieSegmentation?: SegmenterClass }).SelfieSegmentation;
        if (!Seg) return null;
        const seg = new Seg({ locateFile: (file) => `${BASE}${file}` });
        seg.setOptions({ modelSelection: 0, selfieMode: false });
        await seg.initialize();
        return seg;
      } catch {
        return null;
      }
    })();
  }
  return loading;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("image"));
    img.src = src;
  });
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const id = window.setTimeout(() => reject(new Error("timeout")), ms);
    p.then(
      (v) => {
        window.clearTimeout(id);
        resolve(v);
      },
      (e) => {
        window.clearTimeout(id);
        reject(e);
      },
    );
  });
}

async function run(photo: string): Promise<Cutout | null> {
  const seg = await segmenter();
  if (!seg) return null;
  const img = await loadImage(photo);
  const W = img.naturalWidth;
  const H = img.naturalHeight;
  if (!W || !H) return null;

  // The model answers through a callback; wait for the answer to this photo.
  const mask = await withTimeout(
    new Promise<CanvasImageSource>((resolve, reject) => {
      seg.onResults((r) => resolve(r.segmentationMask));
      seg.send({ image: img }).catch(reject);
    }),
    TIMEOUT_MS,
  );

  // Mask to full size; its alpha says how sure the model is that a pixel is the person.
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const g = c.getContext("2d", { willReadFrequently: true });
  if (!g) return null;
  g.drawImage(mask, 0, 0, W, H);
  const data = g.getImageData(0, 0, W, H);
  const px = data.data;
  let count = 0;
  let minX = W;
  let minY = H;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4 + 3;
      // Firm up the soft edge: below 0.3 is background, above 0.7 is person.
      const a = px[i] / 255;
      const s = Math.min(1, Math.max(0, (a - 0.3) / 0.4));
      const v = Math.round(s * s * (3 - 2 * s) * 255);
      px[i - 3] = px[i - 2] = px[i - 1] = 255;
      px[i] = v;
      if (v > 128) {
        count += 1;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  const share = count / (W * H);
  if (share < MIN_SHARE || share > MAX_SHARE || maxX < 0) return null;
  g.putImageData(data, 0, 0);
  // Keep the photo only where the mask is.
  g.globalCompositeOperation = "source-in";
  g.drawImage(img, 0, 0, W, H);
  g.globalCompositeOperation = "source-over";

  // Crop to the person, with a little room around.
  const pad = Math.round(Math.max(W, H) * 0.02);
  const x0 = Math.max(0, minX - pad);
  const y0 = Math.max(0, minY - pad);
  const x1 = Math.min(W, maxX + pad + 1);
  const y1 = Math.min(H, maxY + pad + 1);
  const out = document.createElement("canvas");
  out.width = x1 - x0;
  out.height = y1 - y0;
  const o = out.getContext("2d");
  if (!o) return null;
  o.drawImage(c, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
  const blob = await new Promise<Blob | null>((resolve) => out.toBlob(resolve, "image/webp", 0.9));
  if (!blob) return null;
  return { src: URL.createObjectURL(blob), width: out.width, height: out.height };
}

/** The person in `photo` on a transparent background, cropped to them, or null. */
export function cutOutPerson(photo: string): Promise<Cutout | null> {
  const job = queue.then(
    () => run(photo).catch(() => null),
    () => run(photo).catch(() => null),
  );
  queue = job;
  return job;
}

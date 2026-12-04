// Measure a text pixel and a background pixel. Each ancestor's opacity applies
// to its background and the content painted over it as a single layer.
export function contrast(element: Element) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  const paint = (color: string) => {
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 1, 1);
  };
  const layers: CSSStyleDeclaration[] = [];
  for (let node: Element | null = element; node; node = node.parentElement) layers.push(getComputedStyle(node));
  const luminance = (withText: boolean) => {
    ctx.clearRect(0, 0, 1, 1);
    ctx.globalCompositeOperation = "destination-over";
    if (withText) paint(layers[0]!.color);
    for (const layer of layers) {
      paint(layer.backgroundColor);
      if (Number(layer.opacity) < 1) {
        ctx.globalCompositeOperation = "destination-in";
        paint(`rgba(0, 0, 0, ${layer.opacity})`);
        ctx.globalCompositeOperation = "destination-over";
      }
    }
    paint("white");
    const pixel = ctx.getImageData(0, 0, 1, 1).data;
    const linear = (byte: number) => {
      const value = byte / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * linear(pixel[0]!) + 0.7152 * linear(pixel[1]!) + 0.0722 * linear(pixel[2]!);
  };
  const text = luminance(true), background = luminance(false);
  return (Math.max(text, background) + 0.05) / (Math.min(text, background) + 0.05);
}

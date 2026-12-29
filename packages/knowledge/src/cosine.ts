/** Dot product. Unit vectors give cosine directly. Quantized input needs its inverse norm. */
export function cosine(a: Float32Array | Int8Array, b: Float32Array): number {
  let dot = 0;
  const length = Math.min(a.length, b.length);
  let i = 0;
  for (; i + 3 < length; i += 4) {
    dot += a[i]! * b[i]!;
    dot += a[i + 1]! * b[i + 1]!;
    dot += a[i + 2]! * b[i + 2]!;
    dot += a[i + 3]! * b[i + 3]!;
  }
  for (; i < length; i++) dot += a[i]! * b[i]!;
  return dot;
}

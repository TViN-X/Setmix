/** Даёт React/WebView отрисовать кадр между тяжёлыми WASM-задачами. */
export async function yieldToMainThread() {
  await new Promise<void>((resolve) => {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    } else {
      window.setTimeout(resolve, 0)
    }
  })
}

// Planted bug: the page throws while rendering.
export default function Page() {
  throw new Error("Planted render crash");
}

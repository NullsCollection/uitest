"use client";

// Planted bug: renders different text on the server and in the browser.
export default function Mismatch() {
  return <p>Rendered on the {typeof window === "undefined" ? "server" : "client"}</p>;
}

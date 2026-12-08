"use client";

import { useEffect } from "react";

// Planted bug: logs an error after mount.
export default function Thrower() {
  useEffect(() => {
    console.error("Planted client console error");
  }, []);
  return <p>Check the console</p>;
}

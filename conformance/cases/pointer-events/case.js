// conformance case: pointer-events
globalThis.__case = "pointer-events";
const under = document.getElementById("under");
under.addEventListener("pointerdown", () => { under.dataset.hit = "1"; });

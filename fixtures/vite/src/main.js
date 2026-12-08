document.querySelector("#app").innerHTML = `
  <main>
    <h1>Vite fixture</h1>
    <button type="button" id="count">count is 0</button>
  </main>
`;
let n = 0;
document.querySelector("#count").addEventListener("click", (e) => {
  e.currentTarget.textContent = `count is ${++n}`;
});

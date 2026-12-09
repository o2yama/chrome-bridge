// node --test は test/ 配下の .js をすべて実行するので、ページの外では何もしない。
if (typeof document !== "undefined") {
  document.getElementById("dummyButton").addEventListener("click", () => {
    document.getElementById("dummyResult").textContent = "clicked";
    document.title = "Dummy clicked";
  });
}

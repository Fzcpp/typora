// conformance case: hidden-toggle
globalThis.__case = "hidden-toggle";
// 三条路径各走一次：property 取消隐藏、setAttribute 隐藏、removeAttribute 取消隐藏。
document.getElementById("a").hidden = false;
document.getElementById("b").setAttribute("hidden", "");
document.getElementById("c").removeAttribute("hidden");

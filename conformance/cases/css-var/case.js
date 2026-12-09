// conformance case: css-var
globalThis.__case = "css-var";
// 与游戏一致：主题变量在脚本里写到根元素上，编译期拿不到这些值。
document.documentElement.style.setProperty("--tone", "#ff5a6e");
document.documentElement.style.setProperty("--tone-soft", "rgba(255, 90, 110, .18)");
document.documentElement.style.setProperty("--ring", "#ffb03a");

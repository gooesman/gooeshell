async function chooseTheme(theme, click, evaluate, until) {
  await click('设置');
  await click('字体与外观');
  await evaluate(`document.querySelector('.theme-choice:has(.theme-swatch.${theme})').click()`);
  await click('保存设置');
  await until(() => evaluate(`document.documentElement.dataset.theme === '${theme}' && !document.querySelector('.settings-dialog')`), theme + ' theme');
}

module.exports = { chooseTheme };

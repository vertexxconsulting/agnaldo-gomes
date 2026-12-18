/**
 * Aplica o tema salvo ANTES do primeiro paint (carregado com
 * strategy="beforeInteractive" em app/layout.tsx), para a página não
 * piscar no tema errado.
 *
 * Espelha exatamente a regra de components/ThemeToggle.tsx:
 * tema claro quando localStorage.theme === 'light', ou quando nada foi
 * salvo e o sistema prefere claro; a classe aplicada é `light` no <html>.
 *
 * DECISÃO (fase 7): NÃO aplicar a classe `dark` aqui. Hoje o padrão do
 * app é o tema claro (#faf8f3 em app/globals.css), o ThemeToggle só
 * alterna a classe `light` e as variantes `dark:` do Tailwind estão
 * presas à classe `.dark` justamente para o modo escuro do sistema não
 * vazar para a tela clara. Se este script passasse a ligar `.dark` pelo
 * sistema ou pelo valor salvo, quem tem o aparelho em modo escuro (ou
 * clicou no toggle uma vez) veria o visual mudar de repente, sem o
 * toggle acompanhar. Para reativar o tema escuro de verdade, mudar
 * ThemeToggle + este arquivo + globals.css juntos, na mesma entrega.
 */
(function () {
  try {
    var salvo = null;
    try {
      salvo = window.localStorage.getItem('theme');
    } catch {
      salvo = null; // localStorage bloqueado (modo privado etc.): segue o sistema
    }
    var sistemaPrefereClaro =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: light)').matches;
    var claro = salvo === 'light' || (salvo === null && sistemaPrefereClaro);
    document.documentElement.classList.toggle('light', claro);
  } catch {
    // Tema é cosmético: nunca pode quebrar o carregamento da página.
  }
})();

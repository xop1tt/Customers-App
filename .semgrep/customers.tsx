// Тесты своих правил Semgrep: semgrep --test .semgrep/
export function Bad({ html }: { html: string }) {
  // ruleid: customers-react-raw-html
  return <div dangerouslySetInnerHTML={{ __html: html }} />;
}

export function Ok({ text }: { text: string }) {
  // ok: customers-react-raw-html
  return <div>{text}</div>;
}

export function run(code: string, el: HTMLElement) {
  // ruleid: customers-js-eval
  eval(code);
  // ruleid: customers-js-eval
  new Function(code);
  // ruleid: customers-react-raw-html
  el.innerHTML = code;
  // ok: customers-react-raw-html
  el.textContent = code;
}

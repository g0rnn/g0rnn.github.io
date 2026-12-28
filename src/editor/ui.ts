// 화면 조각을 만드는 작은 도구들.

export type Refs = Record<string, HTMLElement>;

/** 미리보기에 넣은 글이 같은 id를 가질 수 있어 id 대신 data-ref로 처음에 한 번만 찾는다. */
export function collectRefs(root: HTMLElement): Refs {
  return Object.fromEntries([...root.querySelectorAll<HTMLElement>('[data-ref]')].map((node) => [node.dataset.ref!, node]));
}

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

export function button(label: string, onClick: () => void, className = 'btn'): HTMLButtonElement {
  const node = h('button', { type: 'button', className }, label);
  node.addEventListener('click', onClick);
  return node;
}

export interface Choice<T extends string> {
  id: T;
  label: string;
  primary?: boolean;
}

/** 화면 안의 대화상자로 하나를 고르게 한다. Esc나 취소는 null이다. */
export function choose<T extends string>(
  refs: Refs,
  options: { title: string; text: string; source?: string | null; choices: Choice<T>[] },
): Promise<T | null> {
  const dialog = refs.chooseDialog as HTMLDialogElement;
  refs.chooseTitle.textContent = options.title;
  refs.chooseText.textContent = options.text;
  refs.chooseDetails.hidden = !options.source;
  (refs.chooseDetails as HTMLDetailsElement).open = false;
  (refs.chooseSource as HTMLTextAreaElement).value = options.source ?? '';
  return new Promise((resolve) => {
    dialog.returnValue = '';
    refs.chooseActions.replaceChildren(
      button('취소', () => dialog.close('')),
      ...options.choices.map(({ id, label, primary }) =>
        button(label, () => dialog.close(id), primary ? 'btn btn-primary' : 'btn'),
      ),
    );
    dialog.addEventListener('close', () => resolve((dialog.returnValue || null) as T | null), { once: true });
    dialog.showModal();
  });
}

interface Block {
  html: string;
  nodes: Node[];
}
const rendered = new WeakMap<HTMLElement, Block[]>();

/** 바뀐 블록만 갈아 끼워서 입력할 때 그림이 깜빡이지 않게 한다. */
export function patchBlocks(container: HTMLElement, next: string[]): void {
  const current = rendered.get(container) ?? [];
  let start = 0;
  while (start < current.length && start < next.length && current[start].html === next[start]) start += 1;
  let end = 0;
  while (
    end < current.length - start &&
    end < next.length - start &&
    current[current.length - 1 - end].html === next[next.length - 1 - end]
  ) {
    end += 1;
  }
  for (const block of current.slice(start, current.length - end)) for (const node of block.nodes) node.parentNode?.removeChild(node);
  const after = current.slice(current.length - end);
  const anchor = after.flatMap((block) => block.nodes)[0] ?? null;
  const added = next.slice(start, next.length - end).map((html): Block => {
    const template = document.createElement('template');
    template.innerHTML = html;
    const nodes = [...template.content.childNodes];
    container.insertBefore(template.content, anchor);
    return { html, nodes };
  });
  rendered.set(container, [...current.slice(0, start), ...added, ...after]);
}

/** 실행 취소(Cmd/Ctrl+Z)가 이어지도록 브라우저의 입력 명령으로 넣는다. */
export function insertText(area: HTMLTextAreaElement, start: number, end: number, text: string): void {
  area.focus();
  area.setSelectionRange(start, end);
  const isDone = document.execCommand(text === '' ? 'delete' : 'insertText', false, text);
  if (isDone) return;
  area.setRangeText(text, start, end, 'end');
  area.dispatchEvent(new Event('input', { bubbles: true }));
}

/** 잡으면 풀어 주는 함수를, 다른 탭이 잡고 있으면 null을 준다. */
export function holdLock(name: string): Promise<(() => void) | null> {
  return new Promise((resolve, reject) => {
    navigator.locks
      .request(name, { ifAvailable: true }, (lock) => {
        if (!lock) {
          resolve(null);
          return undefined;
        }
        return new Promise<void>((release) => resolve(release));
      })
      .catch(reject);
  });
}

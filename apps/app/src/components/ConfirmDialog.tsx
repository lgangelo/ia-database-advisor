'use client';

import {
  createContext,
  type FormEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';

/** O que toda ação perigosa precisa dizer antes de acontecer (T-166). */
export interface ConfirmRequest {
  /** A pergunta, com o nome do alvo: `Remover o banco "ERP"?` */
  title: string;
  /** O que acontece ao confirmar. */
  effect: string;
  /** Dá para desfazer? Comece por "Sim" ou "Não" e diga como. */
  undo: string;
  /** Quem é afetado. */
  affected: string;
  /** Texto do botão que executa, com o verbo da ação. */
  action: string;
  /** Exige digitar este texto (só para o que atinge a organização inteira). */
  typeToConfirm?: string;
}

type Confirm = (request: ConfirmRequest) => Promise<boolean>;

/** Fora do provider ninguém confirma: a ação perigosa não acontece. */
const ConfirmContext = createContext<Confirm>(() => Promise.resolve(false));

/** `if (await confirm({...}))`: único jeito de confirmar uma ação perigosa nas telas. */
export const useConfirm = () => useContext(ConfirmContext);

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [request, setRequest] = useState<ConfirmRequest | null>(null);
  const answer = useRef<((ok: boolean) => void) | null>(null);

  const settle = useCallback((ok: boolean) => {
    answer.current?.(ok);
    answer.current = null;
    setRequest(null);
  }, []);
  const confirm = useCallback<Confirm>((next) => {
    answer.current?.(false);
    return new Promise((resolve) => {
      answer.current = resolve;
      setRequest(next);
    });
  }, []);
  // Trocar de tela com o diálogo aberto vale como "Voltar".
  useEffect(() => () => answer.current?.(false), []);

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      {request && <OpenDialog request={request} onAnswer={settle} />}
    </ConfirmContext.Provider>
  );
}

/** `<dialog>` nativo: prende o foco, fecha com Esc. */
function OpenDialog(props: { request: ConfirmRequest; onAnswer: (ok: boolean) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const opener = useRef<Element | null>(null);
  const titleId = useId();
  useEffect(() => {
    const d = dialog.current;
    opener.current ??= document.activeElement;
    d?.showModal();
    // Começa no campo a digitar ou em "Voltar": Enter por engano não executa nada.
    d?.querySelector<HTMLElement>('input, [data-back]')?.focus();
    return () => {
      d?.close();
      // O diálogo já saiu da página: o navegador não devolve o foco sozinho.
      if (opener.current instanceof HTMLElement) opener.current.focus();
    };
  }, []);

  return (
    <dialog
      ref={dialog}
      className="confirm-dialog"
      aria-labelledby={titleId}
      aria-describedby={`${titleId}-corpo`}
      onCancel={(e) => {
        e.preventDefault();
        props.onAnswer(false);
      }}
    >
      <ConfirmBody request={props.request} titleId={titleId} onAnswer={props.onAnswer} />
    </dialog>
  );
}

export function ConfirmBody(props: {
  request: ConfirmRequest;
  titleId: string;
  onAnswer: (ok: boolean) => void;
}) {
  const { request: r, titleId } = props;
  const [typed, setTyped] = useState('');
  const ready = !r.typeToConfirm || typed.trim() === r.typeToConfirm;

  function submit(e: FormEvent) {
    e.preventDefault();
    if (ready) props.onAnswer(true);
  }

  return (
    <form onSubmit={submit}>
      <h2 id={titleId}>{r.title}</h2>
      <dl id={`${titleId}-corpo`}>
        <dt>O que acontece</dt>
        <dd>{r.effect}</dd>
        <dt>Dá para desfazer?</dt>
        <dd>{r.undo}</dd>
        <dt>Quem é afetado</dt>
        <dd>{r.affected}</dd>
      </dl>
      {r.typeToConfirm && (
        <div className="field">
          <label htmlFor={`${titleId}-texto`}>
            Digite &quot;{r.typeToConfirm}&quot; para confirmar
          </label>
          <input
            id={`${titleId}-texto`}
            autoComplete="off"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
          />
        </div>
      )}
      <div className="actions-row">
        <button type="button" className="secondary" data-back onClick={() => props.onAnswer(false)}>
          Voltar
        </button>
        <button type="submit" className="danger" disabled={!ready}>
          {r.action}
        </button>
      </div>
    </form>
  );
}

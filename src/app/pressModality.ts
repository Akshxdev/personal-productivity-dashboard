/**
 * Which input the person used last, recorded on <html> as
 * data-input-modality="pointer" | "keyboard".
 *
 * The press scale in styles.css is gated on "pointer" because CSS alone
 * cannot tell a pointer :active from a keyboard :active: both fire on a
 * Space/Enter press. Keyboard activation is repeated hundreds of times a
 * day and must never animate; a pointer press should feel answered. The
 * listeners run in the capture phase, so the attribute is updated before
 * the press that follows is styled.
 */

export const INPUT_MODALITY_ATTR = 'data-input-modality';

type ModalityListener = () => void;

interface ModalityTarget {
  documentElement: {
    setAttribute(name: string, value: string): void;
  };
  addEventListener(type: string, listener: ModalityListener, capture: boolean): void;
  removeEventListener(type: string, listener: ModalityListener, capture: boolean): void;
}

export function installPressModality(doc: Document = document): () => void {
  const target = doc as unknown as ModalityTarget;
  const root = target.documentElement;
  const onPointerDown: ModalityListener = () => {
    root.setAttribute(INPUT_MODALITY_ATTR, 'pointer');
  };
  const onKeyDown: ModalityListener = () => {
    root.setAttribute(INPUT_MODALITY_ATTR, 'keyboard');
  };
  target.addEventListener('pointerdown', onPointerDown, true);
  target.addEventListener('keydown', onKeyDown, true);
  return () => {
    target.removeEventListener('pointerdown', onPointerDown, true);
    target.removeEventListener('keydown', onKeyDown, true);
  };
}

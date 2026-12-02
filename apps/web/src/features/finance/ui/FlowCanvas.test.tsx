import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createEmptyDiagram } from '@/features/finance/lib/document';
import { executeFlow } from '@/features/finance/lib/execute';
import {
  addAccount,
  addFrame,
  addHolding,
  addJob,
  addJobAsset,
  connect,
  setJobBalance,
  updateFlow,
  updateHolding,
} from '@/features/finance/lib/operations';
import type {
  Anchor,
  Diagram,
  FrameId,
  NodeId,
  Point,
  Rect,
  Size,
} from '@/features/finance/model/types';
import { NO_FINANCE_CAMERA_VIEWS } from '@/features/finance/lib/cameraViews';

import { FlowCanvas, type Selection } from './FlowCanvas';

vi.mock('@/features/finance/data/financeDocuments', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/finance/data/financeDocuments')>()),
  readFinanceDocument: async () => ({ payload: NO_FINANCE_CAMERA_VIEWS, revision: 1 }),
  writeFinanceDocument: async (_key: string, payload: unknown) => ({ payload, revision: 2 }),
}));

afterEach(cleanup);

function TestWrapper({ children }: { children: ReactNode }) {
  const [client] = useState(() => {
    const next = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Infinity },
        mutations: { retry: false },
      },
    });
    // Cached payload renders immediately, but the store still rehydrates its
    // acknowledged revision through the mocked reader before allowing gestures.
    next.setQueryData(['finance-documents', 'finance-camera-views'], NO_FINANCE_CAMERA_VIEWS);
    return next;
  });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function populated(id = 'd1'): Diagram {
  let diagram = createEmptyDiagram(id);
  diagram = addJob(diagram, { id: 'job-1', position: { x: 40, y: 40 } });
  diagram = addAccount(diagram, { id: 'acc-1', position: { x: 400, y: 300 } });
  return diagram;
}

function canvasProps() {
  return {
    selection: null,
    connectMode: false,
    connectFrom: null,
    frameMode: false,
    onSelect: vi.fn(),
    onMoveNode: vi.fn(),
    onAnchorClick: vi.fn(),
    onCreateFrame: vi.fn(),
    onMoveFrame: vi.fn(),
    onResizeFrame: vi.fn(),
  };
}

function renderCanvas(diagram: Diagram) {
  return render(<FlowCanvas diagram={diagram} {...canvasProps()} />, { wrapper: TestWrapper });
}

type KeyboardCanvasProps = {
  diagram: Diagram;
  onSelect?: (selection: Selection) => void;
  onMoveNode?: (id: NodeId, position: Point) => void;
  onAnchorClick?: (id: NodeId, anchor: Anchor) => void;
  onConnectModeChange?: (active: boolean) => void;
  onCreateFrame?: (rect: Rect) => void;
  onResizeFrame?: (id: FrameId, position: Point, size: Size) => void;
};

/** Mirrors FinancePage's shared selection/connect state without mounting the page. */
function KeyboardCanvas({
  diagram,
  onSelect = vi.fn(),
  onMoveNode = vi.fn(),
  onAnchorClick = vi.fn(),
  onConnectModeChange = vi.fn(),
  onCreateFrame = vi.fn(),
  onResizeFrame = vi.fn(),
}: KeyboardCanvasProps) {
  const [selection, setSelection] = useState<Selection>(null);
  const [connectMode, setConnectMode] = useState(false);
  const [connectFrom, setConnectFrom] = useState<{ nodeId: string; anchor: Anchor } | null>(null);

  return (
    <FlowCanvas
      diagram={diagram}
      selection={selection}
      connectMode={connectMode}
      connectFrom={connectFrom}
      frameMode={false}
      onSelect={(next) => {
        setSelection(next);
        onSelect(next);
      }}
      onMoveNode={onMoveNode}
      onAnchorClick={(nodeId, anchor) => {
        onAnchorClick(nodeId, anchor);
        if (!connectFrom) setConnectFrom({ nodeId, anchor });
        else if (connectFrom.nodeId !== nodeId) {
          setConnectFrom(null);
          setConnectMode(false);
        }
      }}
      onCreateFrame={onCreateFrame}
      onMoveFrame={vi.fn()}
      onResizeFrame={onResizeFrame}
      onConnectModeChange={(active) => {
        onConnectModeChange(active);
        setConnectMode(active);
        if (!active) setConnectFrom(null);
      }}
    />
  );
}

describe('canvas keyboard route', () => {
  it('opens shortcut help from the canvas keyboard and returns focus after closing', () => {
    renderCanvas(populated());
    const canvas = screen.getByRole('region', { name: 'Diagram canvas' });
    const help = () => screen.queryByRole('region', { name: 'Canvas keyboard shortcuts' });
    expect(screen.queryByRole('button', { name: /^keyboard shortcuts$/i })).toBeNull();
    expect(help()).toBeNull();
    canvas.focus();
    fireEvent.keyDown(canvas, { key: '?' });
    expect(help()).toBeVisible();
    fireEvent.keyDown(canvas, { key: 'Escape' });
    expect(help()).toBeNull();
    fireEvent.keyDown(canvas, { key: '?' });
    const close = screen.getByRole('button', { name: 'Close shortcuts' });
    close.focus();
    fireEvent.click(close);
    expect(help()).toBeNull();
    expect(canvas).toHaveFocus();
  });

  function viewportOf(container: HTMLElement): HTMLDivElement {
    return container.firstElementChild as HTMLDivElement;
  }

  it('selects nodes by their spatial neighbours, not their document order', () => {
    const onSelect = vi.fn();
    const { container } = render(<KeyboardCanvas diagram={populated()} onSelect={onSelect} />, {
      wrapper: TestWrapper,
    });
    const viewport = viewportOf(container);
    viewport.focus();

    fireEvent.keyDown(viewport, { key: 'ArrowRight' });
    fireEvent.keyDown(viewport, { key: 'ArrowRight' });

    expect(onSelect).toHaveBeenNthCalledWith(1, { type: 'node', id: 'job-1' });
    expect(onSelect).toHaveBeenNthCalledWith(2, { type: 'node', id: 'acc-1' });
    expect(screen.getByLabelText('Account Account').className).toContain('selected');
  });

  it('moves a selected node with fine and coarse keyboard steps', () => {
    const onMoveNode = vi.fn();
    const { container } = render(<KeyboardCanvas diagram={populated()} onMoveNode={onMoveNode} />, {
      wrapper: TestWrapper,
    });
    const viewport = viewportOf(container);
    viewport.focus();
    fireEvent.keyDown(viewport, { key: 'ArrowRight' });

    fireEvent.keyDown(viewport, { key: 'ArrowRight', shiftKey: true });
    fireEvent.keyDown(viewport, { key: 'ArrowDown', shiftKey: true, altKey: true });

    expect(onMoveNode).toHaveBeenNthCalledWith(1, 'job-1', { x: 50, y: 40 });
    expect(onMoveNode).toHaveBeenNthCalledWith(2, 'job-1', { x: 50, y: 90 });
    expect(screen.getByLabelText('Job Job')).toHaveStyle({ left: '50px', top: '90px' });
  });

  it('chooses source and destination anchors through the canvas, then can cancel a new connection', () => {
    const onAnchorClick = vi.fn();
    const onConnectModeChange = vi.fn();
    const { container } = render(
      <KeyboardCanvas
        diagram={populated()}
        onAnchorClick={onAnchorClick}
        onConnectModeChange={onConnectModeChange}
      />,
      { wrapper: TestWrapper },
    );
    const viewport = viewportOf(container);
    viewport.focus();
    fireEvent.keyDown(viewport, { key: 'ArrowRight' });
    fireEvent.keyDown(viewport, { key: 'c' });
    fireEvent.keyDown(viewport, { key: 'Enter' });
    fireEvent.keyDown(viewport, { key: 'ArrowRight' });
    fireEvent.keyDown(viewport, { key: 'a' });
    fireEvent.keyDown(viewport, { key: 'Enter' });

    expect(onAnchorClick).toHaveBeenNthCalledWith(1, 'job-1', 'r');
    expect(onAnchorClick).toHaveBeenNthCalledWith(2, 'acc-1', 'br');

    fireEvent.keyDown(viewport, { key: 'ArrowLeft' });
    fireEvent.keyDown(viewport, { key: 'c' });
    fireEvent.keyDown(viewport, { key: 'Escape' });
    expect(onConnectModeChange).toHaveBeenLastCalledWith(false);
  });

  it('creates, selects, and resizes frames without moving focus into frame handles', () => {
    const onCreateFrame = vi.fn();
    const onResizeFrame = vi.fn();
    const diagram = addFrame(populated(), {
      id: 'f1',
      position: { x: 0, y: 0 },
      size: { width: 320, height: 240 },
      name: 'Savings',
    });
    const { container } = render(
      <KeyboardCanvas
        diagram={diagram}
        onCreateFrame={onCreateFrame}
        onResizeFrame={onResizeFrame}
      />,
      { wrapper: TestWrapper },
    );
    const viewport = viewportOf(container);
    viewport.focus();

    fireEvent.keyDown(viewport, { key: 'f', shiftKey: true });
    expect(onCreateFrame).toHaveBeenCalledWith(
      expect.objectContaining({ width: 180, height: 150 }),
    );

    fireEvent.keyDown(viewport, { key: 'f' });
    fireEvent.keyDown(viewport, { key: 'ArrowRight', ctrlKey: true, shiftKey: true });
    expect(onResizeFrame).toHaveBeenCalledWith('f1', { x: 0, y: 0 }, { width: 330, height: 240 });
  });

  it('selects flows from the canvas so their properties remain reachable by Tab', () => {
    const onSelect = vi.fn();
    const base = populated();
    const diagram: Diagram = {
      ...base,
      flows: {
        'flow-1': {
          id: 'flow-1',
          from: 'job-1',
          to: 'acc-1',
          fromAnchor: 'r',
          toAnchor: 'l',
          amount: 10,
          asset: 'USD',
          label: '',
          notes: '',
          labelOffset: null,
        },
      },
      flowOrder: ['flow-1'],
    };
    const { container } = render(<KeyboardCanvas diagram={diagram} onSelect={onSelect} />, {
      wrapper: TestWrapper,
    });
    const viewport = viewportOf(container);
    viewport.focus();

    fireEvent.keyDown(viewport, { key: 'e' });

    expect(onSelect).toHaveBeenCalledWith({ type: 'flow', id: 'flow-1' });
  });
});

describe('camera controls', () => {
  it('offers fit without separate zoom controls', () => {
    renderCanvas(populated());
    expect(screen.getByRole('button', { name: 'Fit the diagram in view' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Zoom in' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Zoom out' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reset zoom to 100%' })).not.toBeInTheDocument();
  });
});

describe('executing a flow', () => {
  it('keeps node footprints and positions fixed as amounts and activity change', () => {
    let diagram = populated();
    diagram = addJobAsset(diagram, 'job-1', 'USD');
    diagram = setJobBalance(diagram, 'job-1', 'USD', 1000);
    const added = addHolding(diagram, {
      id: 'holding-1',
      accountId: 'acc-1',
      asset: 'USD',
      position: { x: 600, y: 300 },
    });
    if (!added.ok) throw new Error('fixture should add holding');
    const connected = connect(added.value, {
      id: 'flow-1',
      from: 'job-1',
      to: 'holding-1',
      amount: 1000,
    });
    if (!connected.ok) throw new Error('fixture should connect flow');

    const props = canvasProps();
    const { rerender } = render(<FlowCanvas diagram={connected.value} {...props} />, {
      wrapper: TestWrapper,
    });
    const before = Object.fromEntries(
      ['job-1', 'acc-1', 'holding-1'].map((id) => {
        const style = document
          .querySelector<HTMLElement>(`[data-node-id="${id}"]`)
          ?.getAttribute('style');
        return [id, style];
      }),
    );

    rerender(<FlowCanvas diagram={executeFlow(connected.value, 'flow-1')} {...props} />);
    for (const id of ['job-1', 'acc-1', 'holding-1']) {
      const node = document.querySelector<HTMLElement>(`[data-node-id="${id}"]`);
      expect(node?.getAttribute('style')).toBe(before[id]);
    }
  });

  it('keeps both accounts fixed when money moves between their holdings', () => {
    let diagram = addAccount(createEmptyDiagram('d2'), {
      id: 'source-account',
      position: { x: 40, y: 40 },
    });
    diagram = addAccount(diagram, {
      id: 'target-account',
      position: { x: 400, y: 40 },
    });
    for (const [id, accountId, x] of [
      ['source', 'source-account', 40],
      ['target', 'target-account', 400],
    ] as const) {
      const added = addHolding(diagram, {
        id,
        accountId,
        asset: 'USD',
        position: { x, y: 180 },
      });
      if (!added.ok) throw new Error('fixture should add holding');
      diagram = added.value;
    }
    diagram = updateHolding(diagram, 'source', { amount: 1000 });
    diagram = updateHolding(diagram, 'target', { amount: 0 });
    const connected = connect(diagram, {
      id: 'flow-1',
      from: 'source',
      to: 'target',
      amount: 1000,
    });
    if (!connected.ok) throw new Error('fixture should connect flow');

    const props = canvasProps();
    const { rerender } = render(<FlowCanvas diagram={connected.value} {...props} />, {
      wrapper: TestWrapper,
    });
    const styleOf = (id: string) =>
      document.querySelector<HTMLElement>(`[data-node-id="${id}"]`)?.getAttribute('style');
    const before = ['source-account', 'target-account', 'source', 'target'].map(styleOf);

    rerender(<FlowCanvas diagram={executeFlow(connected.value, 'flow-1')} {...props} />);
    expect(['source-account', 'target-account', 'source', 'target'].map(styleOf)).toEqual(before);
  });
});

describe('minimap', () => {
  it('marks every node on the canvas', () => {
    renderCanvas(populated());
    const minimap = screen.getByRole('img', { name: 'Diagram minimap' });
    expect(minimap.querySelectorAll('rect')).toHaveLength(2);
  });

  it('stays away while there is nothing to map', () => {
    renderCanvas(createEmptyDiagram('empty'));
    expect(screen.queryByRole('img', { name: 'Diagram minimap' })).not.toBeInTheDocument();
    expect(screen.getByText('Nothing here yet')).toBeInTheDocument();
  });
});

describe('flow labels', () => {
  it('draws an edited label above the amount', () => {
    let diagram = addAccount(createEmptyDiagram('label'), {
      id: 'source-account',
      position: { x: 0, y: 0 },
    });
    const source = addHolding(diagram, {
      id: 'source',
      accountId: 'source-account',
      asset: 'USD',
      position: { x: 0, y: 0 },
    });
    if (!source.ok) throw new Error('fixture should add source holding');
    diagram = addAccount(source.value, { id: 'target-account', position: { x: 400, y: 0 } });
    const target = addHolding(diagram, {
      id: 'target',
      accountId: 'target-account',
      asset: 'USD',
      position: { x: 400, y: 0 },
    });
    if (!target.ok) throw new Error('fixture should add target holding');
    const flow = connect(target.value, { id: 'f1', from: 'source', to: 'target', amount: 50 });
    if (!flow.ok) throw new Error('fixture should connect holdings');

    renderCanvas(updateFlow(flow.value, 'f1', { label: 'Salary' }));
    expect(screen.getByText('Salary')).toBeInTheDocument();
  });
});

/**
 * A press that starts a gesture has to claim the default, or the browser reads
 * the same drag as a text selection and the labels light up blue behind the
 * thing being moved. These check the claim is made, since the stylesheet half of
 * the fix cannot be seen from jsdom.
 */
describe('gestures do not double as text selection', () => {
  function pressed(element: Element): boolean {
    // fireEvent returns false once a listener has prevented the default.
    return !fireEvent.pointerDown(element, { bubbles: true, cancelable: true, pointerId: 1 });
  }

  it('claims the press that starts a node drag', () => {
    renderCanvas(populated());
    expect(pressed(screen.getByLabelText('Job Job'))).toBe(true);
  });

  it('claims the press that starts a pan', () => {
    const { container } = renderCanvas(populated());
    const viewport = container.firstElementChild;
    expect(viewport).not.toBeNull();
    expect(pressed(viewport as Element)).toBe(true);
  });

  it('claims the press that starts a frame move', () => {
    renderCanvas(
      addFrame(populated(), {
        id: 'f1',
        position: { x: 0, y: 0 },
        size: { width: 320, height: 240 },
        name: 'Savings',
      }),
    );
    const header = screen.getByTitle('Drag to move the frame');
    expect(pressed(header)).toBe(true);
  });

  it('leaves a press on the fit control alone, so it still takes a click', () => {
    renderCanvas(populated());
    // Not a gesture: the button needs its default to focus and activate.
    expect(pressed(screen.getByRole('button', { name: 'Fit the diagram in view' }))).toBe(false);
  });
});

/**
 * Saving is a round trip and the canvas draws from the saved document, so a node
 * that waited for the write to land trailed the pointer and stopped dead when one
 * was slow. These drive a drag while the diagram prop never changes — storage
 * saying nothing at all — and expect the node to have moved anyway.
 */
describe('a drag draws itself, without waiting for storage', () => {
  function drag(element: Element, to: { x: number; y: number }) {
    fireEvent.pointerDown(element, {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      clientX: 50,
      clientY: 50,
    });
    fireEvent.pointerMove(element, { bubbles: true, pointerId: 1, clientX: to.x, clientY: to.y });
  }

  it('moves the node with the pointer while the document stays put', () => {
    const props = canvasProps();
    // The job sits at 40,40 and is grabbed 10px in, so it lands at 140,140.
    render(<FlowCanvas diagram={populated()} {...props} />, { wrapper: TestWrapper });
    const node = screen.getByLabelText('Job Job');

    drag(node, { x: 150, y: 150 });

    expect(node).toHaveStyle({ left: '140px', top: '140px' });
    // Storage is still told; it is only no longer what the canvas draws from.
    expect(props.onMoveNode).toHaveBeenCalledWith('job-1', { x: 140, y: 140 });
  });

  it('carries what is drawn from it rather than leaving it behind', () => {
    // The account owns a holding, so a tether is drawn between the two.
    const held = addHolding(populated(), {
      id: 'h1',
      accountId: 'acc-1',
      asset: 'USD',
      position: { x: 600, y: 300 },
    });
    if (!held.ok) throw new Error('the fixture should hold an asset');

    const { container } = render(<FlowCanvas diagram={held.value} {...canvasProps()} />, {
      wrapper: TestWrapper,
    });
    const before = container.querySelector('svg path')?.getAttribute('d');
    expect(before).toBeTruthy();

    drag(screen.getByLabelText('Account Account'), { x: 400, y: 400 });

    expect(container.querySelector('svg path')?.getAttribute('d')).not.toBe(before);
  });

  it('hands the position back to the document once the gesture ends', () => {
    const props = canvasProps();
    const { rerender } = render(<FlowCanvas diagram={populated()} {...props} />, {
      wrapper: TestWrapper,
    });
    const node = screen.getByLabelText('Job Job');

    drag(node, { x: 150, y: 150 });
    fireEvent.pointerUp(node, { bubbles: true, pointerId: 1 });

    // Storage never caught up, so the node falls back to where the document says.
    rerender(<FlowCanvas diagram={populated()} {...props} />);
    expect(screen.getByLabelText('Job Job')).toHaveStyle({ left: '40px', top: '40px' });
  });
});

describe('frames', () => {
  function framed(): Diagram {
    let diagram = populated();
    // Wide enough to enclose the job at 40,40 and nothing else.
    diagram = addFrame(diagram, {
      id: 'f1',
      position: { x: 0, y: 0 },
      size: { width: 320, height: 240 },
      name: 'Savings',
    });
    return diagram;
  }

  it('draws the frame with its name and what it holds', () => {
    renderCanvas(framed());
    const frame = screen.getByLabelText('Frame Savings');
    expect(frame).toBeInTheDocument();
    expect(frame).toHaveTextContent('Savings');
    expect(frame).toHaveTextContent('1 node');
  });

  it('counts nothing when the rectangle encloses nothing', () => {
    const diagram = addFrame(populated(), {
      id: 'f1',
      position: { x: 4000, y: 4000 },
      size: { width: 300, height: 300 },
      name: 'Empty',
    });
    renderCanvas(diagram);
    expect(screen.getByLabelText('Frame Empty')).toHaveTextContent('0 nodes');
  });

  it('puts the frame on the minimap', () => {
    renderCanvas(framed());
    // Two nodes and the frame; the view marker stays off until jsdom has a size.
    expect(
      screen.getByRole('img', { name: 'Diagram minimap' }).querySelectorAll('rect'),
    ).toHaveLength(3);
  });

  it('shows a frame even on a diagram with no nodes left', () => {
    const diagram = addFrame(createEmptyDiagram('bare'), {
      id: 'f1',
      position: { x: 0, y: 0 },
      size: { width: 300, height: 300 },
    });
    renderCanvas(diagram);
    expect(screen.getByLabelText('Frame Frame 1')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Diagram minimap' })).toBeInTheDocument();
  });
});

/**
 * On a phone the canvas has no wheel, and it declares `touch-action: none`, so
 * the browser does not zoom the page either: before this, two fingers did
 * nothing but let the first one keep panning. They now zoom as the investing
 * chart's do.
 */
describe('two fingers zoom the canvas', () => {
  type Kind = 'pointerDown' | 'pointerMove' | 'pointerUp';
  function touch(kind: Kind, element: Element, pointerId: number, x: number, y: number) {
    fireEvent[kind](element, {
      bubbles: true,
      cancelable: true,
      pointerId,
      pointerType: 'touch',
      clientX: x,
      clientY: y,
    });
  }

  function camera(container: HTMLElement) {
    // Inspect the DOM style directly: jsdom's attribute-substring selector
    // incorrectly misses a value containing an opening parenthesis.
    const surface = [...container.querySelectorAll<HTMLElement>('[style]')].find((element) =>
      element.style.transform.includes('scale('),
    )!;
    const [, x, y, zoom] =
      /translate\((-?[\d.]+)px(?:,\s*(-?[\d.]+)px)?\) scale\((-?[\d.]+)\)/.exec(
        surface.style.transform,
      )!;
    return { x: Number(x), y: Number(y ?? 0), zoom: Number(zoom) };
  }

  it('zooms in as the fingers spread and out as they close', async () => {
    const { container } = renderCanvas(populated());
    const canvas = screen.getByRole('region', { name: 'Diagram canvas' });
    await waitFor(() => expect(canvas).not.toHaveAttribute('aria-busy'));
    const before = camera(container).zoom;

    touch('pointerDown', canvas, 1, 200, 200);
    touch('pointerDown', canvas, 2, 250, 200);
    touch('pointerMove', canvas, 2, 300, 200);
    expect(camera(container).zoom).toBeCloseTo(Math.min(3, before * 2));

    touch('pointerMove', canvas, 2, 225, 200);
    expect(camera(container).zoom).toBeCloseTo(Math.max(0.25, before / 2));
  });

  it('pinches rather than dragging a node the second finger happens to land on', async () => {
    const props = canvasProps();
    const { container } = render(<FlowCanvas diagram={populated()} {...props} />, {
      wrapper: TestWrapper,
    });
    const canvas = screen.getByRole('region', { name: 'Diagram canvas' });
    const node = screen.getByLabelText('Job Job');
    await waitFor(() => expect(canvas).not.toHaveAttribute('aria-busy'));
    const before = camera(container).zoom;

    touch('pointerDown', canvas, 1, 300, 300);
    touch('pointerDown', node, 2, 60, 60);
    touch('pointerMove', node, 2, 20, 20);

    expect(camera(container).zoom).not.toBe(before);
    expect(props.onMoveNode).not.toHaveBeenCalled();
  });

  it('hands the canvas back to the remaining finger as a pan once the other lifts', async () => {
    const { container } = renderCanvas(populated());
    const canvas = screen.getByRole('region', { name: 'Diagram canvas' });
    await waitFor(() => expect(canvas).not.toHaveAttribute('aria-busy'));
    touch('pointerDown', canvas, 1, 200, 200);
    touch('pointerDown', canvas, 2, 300, 200);
    touch('pointerMove', canvas, 2, 400, 200);
    touch('pointerUp', canvas, 2, 400, 200);
    const afterPinch = camera(container);

    touch('pointerMove', canvas, 1, 230, 240);
    const panned = camera(container);
    expect(panned.zoom).toBe(afterPinch.zoom);
    expect(panned.x - afterPinch.x).toBeCloseTo(30);
    expect(panned.y - afterPinch.y).toBeCloseTo(40);
  });
});

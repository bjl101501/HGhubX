import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { isMobile } from "../../shared/api/api";
import { formatI18nList, tr } from "../../shared/i18n";
import type { SeasonItem } from "../../shared/model/seasonMatch";
import { useAccountScope, useSourceState } from "../../shared/model/store";
import type { useSeasons } from "../../shared/model/useSeasons";
import { HorizontalShelf } from "../../shared/ui/HorizontalShelf";
import { useLongPress } from "../../shared/ui/hooks/useLongPress";
import { ILink, IRefresh, ISearch } from "../../shared/ui/icons";
import { Button, Form, Input } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { Modal, Sheet } from "../../shared/ui/ios/overlays";
import { ConfirmDialog, DialogHeader, Img } from "../../shared/ui/ui";
import "./SeasonBar.css";

type SeasonBarProps = {
  model: ReturnType<typeof useSeasons>;
  currentId: number;
  onPick: (item: SeasonItem) => void;
};

type Pending = { action: "link" | "unlink"; id: number };

function seasonName(item: SeasonItem) {
  return item.season == null ? item.title : tr("series.season", item.season);
}

function SeasonPill({ item, current, onPick, onRemove }: {
  item: SeasonItem;
  current: boolean;
  onPick: () => void;
  onRemove: () => void;
}) {
  const press = useLongPress({
    enabled: !current,
    onLongPress: onRemove,
    allowContextMenu: true,
    allowKeyboardMenu: true,
  });
  const name = seasonName(item);
  return (
    <Button {...press.bind} aria-current={current || undefined} aria-pressed={current}
      aria-label={name === item.title ? name : formatI18nList([name, item.title])}
      title={item.title} className="ios-filter-pill shrink-0 snap-center tabular-nums pressable"
      onClick={event => {
        if (!current && !press.consumeSuppressedClick(event)) onPick();
      }}>
      <span className="truncate">{name}</span>
    </Button>
  );
}

function SeasonInfo({ item }: { item: SeasonItem }) {
  const meta = formatI18nList([item.season == null ? "" : seasonName(item), item.author ?? ""].filter(Boolean));
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2.5">
      {item.cover && (
        <div className="relative w-9 h-12 shrink-0 overflow-hidden rounded-(--r-sm) bg-s3">
          <Img src={item.cover} adaptive />
        </div>
      )}
      <div className="min-w-0 text-[13px] [overflow-wrap:anywhere]">
        <div className="font-semibold">{item.title || seasonName(item)}</div>
        {meta && <div className="mt-0.5 text-xs text-mut">{meta}</div>}
      </div>
    </div>
  );
}

function SeasonGroup({ items, action, currentId, onRequest }: {
  items: SeasonItem[];
  action: Pending["action"];
  currentId: number;
  onRequest: (request: Pending) => void;
}) {
  if (!items.length) return null;
  const adding = action === "link";
  const label = adding ? tr("series.link") : tr("series.unlink");
  return (
    <section className="mt-3">
      <h3 className="text-xs font-semibold text-mut">{adding ? tr("series.possible") : tr("series.seasons")}</h3>
      {items.map(item => (
        <div key={item.id} aria-current={item.id === currentId || undefined}
          className={`flex items-center gap-2 py-2 ${item.id === currentId ? "text-primary" : "text-on"}`}>
          <SeasonInfo item={item} />
          {item.id !== currentId && (
            <Button variant={adding ? "secondary" : "ghost"}
              className={`max-w-[45%] shrink-0 min-h-11 px-2 text-xs font-semibold ${adding ? "" : "text-danger"}`}
              aria-label={formatI18nList([label, item.title])} aria-haspopup="dialog"
              onClick={() => onRequest({ action, id: item.id })}>
              {label}
            </Button>
          )}
        </div>
      ))}
    </section>
  );
}

/** 与集数和排序按钮共用标题行，不占用下方选集网格的高度。 */
export default function SeasonBar(props: SeasonBarProps) {
  const { capabilities, lineEpoch } = useSourceState();
  const { accountScope, accountGeneration } = useAccountScope();
  const { seasons, suggestions } = props.model;
  if (!capabilities.search && seasons.length < 2 && !suggestions.length) return null;
  // 切换作用域时一并销毁未提交的搜索、长按和确认状态。
  return <SeasonControls key={`${accountScope}:${accountGeneration()}:${lineEpoch}:${props.currentId}`}
    {...props} canSearch={capabilities.search} />;
}

function SeasonControls({ model, currentId, onPick, canSearch }: SeasonBarProps & { canSearch: boolean }) {
  const { seasons, suggestions, searching, failed } = model;
  const [managing, setManaging] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [query, setQuery] = useState("");
  const [submitted, setSubmitted] = useState("");
  const bar = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const linked = new Set(seasons.map(item => item.id));
  const candidates = suggestions.filter(item => item.id !== currentId && !linked.has(item.id));
  const unlinking = pending?.action === "unlink";
  const target = pending && pending.id !== currentId
    ? (unlinking ? seasons : candidates).find(item => item.id === pending.id) : undefined;
  const actionLabel = unlinking ? tr("series.unlink") : tr("series.link");
  const currentIndex = seasons.findIndex(item => item.id === currentId);

  useEffect(() => {
    if (pending && !target) setPending(null);
  }, [pending, target]);

  useLayoutEffect(() => {
    // 只移动横栏，不滚动外层选集面板或页面。
    const pill = bar.current?.querySelector<HTMLElement>('[aria-current="true"]');
    const rail = pill?.parentElement;
    if (pill && rail) rail.scrollLeft = pill.offsetLeft - (rail.clientWidth - pill.offsetWidth) / 2;
  }, [currentIndex, seasons.length]);

  const runSearch = (value: string) => {
    if (searching) return;
    input.current?.blur();
    if (list.current) list.current.scrollTop = 0;
    setSubmitted(value);
    setQuery(value);
    if (value) model.search(value);
    else model.refresh();
  };

  const close = () => setManaging(false);
  const manager = (
    <div data-sheet-body="" className="flex min-h-0 flex-col">
      <DialogHeader title={tr("series.manage")} onClose={close} actions={canSearch && (
        <Button className="ios-icon-button" aria-label={tr("common.refresh")} title={tr("common.refresh")}
          disabled={searching} onClick={() => runSearch("")}><IRefresh size={16} /></Button>
      )} />
      <div ref={list} className="scroll-y min-h-0 px-4 pt-3 pb-4">
        {canSearch && (
          <Form className="flex items-center gap-2 pl-4 pr-1" role="search" onSubmit={event => {
            event.preventDefault();
            if (query.trim()) runSearch(query.trim());
          }}>
            <Input ref={input} className="flex-1" type="search" enterKeyHint="search"
              value={query} onChange={event => setQuery(event.target.value)} placeholder={tr("series.search")} />
            <Button type="submit" className="ios-icon-button" disabled={searching || !query.trim()}
              aria-label={tr("common.search")}><ISearch size={17} /></Button>
          </Form>
        )}
        <div role="status" className="text-center text-[13px] text-mut">
          {searching ? <Loader className="my-3 size-5" /> : failed ? (
            <div className="flex items-center justify-center gap-2 pt-2">
              {tr("series.failed")}
              <Button className="px-2 text-primary" onClick={() => runSearch(submitted)}>{tr("common.retry")}</Button>
            </div>
          ) : !candidates.length && (submitted || seasons.length < 2) ? (
            <p className="py-3">{tr("series.empty")}</p>
          ) : null}
        </div>
        <SeasonGroup items={candidates} action="link" currentId={currentId} onRequest={setPending} />
        <SeasonGroup items={seasons} action="unlink" currentId={currentId} onRequest={setPending} />
      </div>
    </div>
  );

  return (
    <>
      <div ref={bar} className="season-bar flex min-w-0 items-center gap-1" data-panel-swipe-ignore="">
        {seasons.length > 1 && (
          <HorizontalShelf label={tr("series.seasons")} itemCount={seasons.length} bleed={false} className="min-w-0">
            {seasons.map(item => (
              <SeasonPill key={item.id} item={item} current={item.id === currentId}
                onPick={() => { if (!pending) onPick(item); }}
                onRemove={() => setPending({ action: "unlink", id: item.id })} />
            ))}
          </HorizontalShelf>
        )}
        <Button className="relative inline-flex size-11 shrink-0 items-center justify-center text-mut"
          title={tr("series.manage")} aria-haspopup="dialog" aria-expanded={managing}
          aria-label={candidates.length ? formatI18nList([tr("series.manage"), tr("series.possible")]) : tr("series.manage")}
          onClick={() => setManaging(true)}>
          <ILink size={18} />
          {candidates.length > 0 && <span aria-hidden="true" className="absolute top-2 right-2 size-2 rounded-full bg-primary" />}
        </Button>
      </div>
      {isMobile
        ? <Sheet open={managing} onClose={close} label={tr("series.manage")} avoidNativeKeyboard>{manager}</Sheet>
        : <Modal open={managing} onClose={close} label={tr("series.manage")} width={480}>{manager}</Modal>}
      {target && (
        <ConfirmDialog open title={actionLabel} confirmLabel={actionLabel} danger={unlinking}
          body={<SeasonInfo item={target} />} onClose={() => setPending(null)}
          onConfirm={() => {
            setPending(null);
            if (unlinking) model.unlink(target);
            else model.link(target);
          }} />
      )}
    </>
  );
}

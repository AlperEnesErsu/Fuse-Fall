import { challengeOf, judgeChallenge, type Challenge } from '../core/challenge';
import { EventBus, type GameEvents } from '../core/events';
import type { ChargeKind, LevelDefinition } from '../core/level';
import { levelsOf, type Campaign } from '../core/progress';
import { SHARED_ID, encodeLevel, missionLink } from '../core/share-code';
import { linkBase } from '../infrastructure/mission-link';
import {
  addBarrel,
  addBlock,
  BASIC_MATERIALS,
  addZone,
  draftProblem,
  draftToLevel,
  emptyDraft,
  previewLevel,
  removeAt,
  type Draft,
  DRAFT_MATERIALS,
  type DraftMaterial,
  levelToDraft,
  type EditAction,
  type EditorTool,
} from '../core/editor';
import { EditorInput, blockAt } from './editor-input';
import type { ContractDef } from '../core/contracts';
import type { LevelResult } from '../core/scoring';
import { LevelSession } from '../core/session';
import { MatterPhysicsWorld } from '../infrastructure/matter-physics';
import { shareClip } from '../infrastructure/share-clip';
import { SANDBOX_TEMPLATES } from '../content/sandbox';
import type { ContentText } from '../content/text';
import { tutorialFor } from '../content/tutorials';
import { featureCard, featuresOf, newFeatures, type FeatureId } from '../content/features';
import { markFeaturesSeen } from '../core/progress';
import { activeLook, builderItemId, newlyAffordable } from '../content/workshop';
import type { SoundDirector } from '../presentation/audio';
import { FULL_VIEW, actionOf, focusOf } from '../presentation/camera';
import { ClipRecorder } from '../presentation/clip-recorder';
import type { Coach } from '../presentation/coach';
import type { JuiceDirector } from '../presentation/juice';
import { setBlockTheme } from '../presentation/materials-art';
import type { Renderer } from '../presentation/renderer';
import { rememberPoses, type Pose } from '../presentation/smoothing';
import { T, language } from '../presentation/strings';
import type { Ui } from '../presentation/ui';
import { newAttempt, settleJob, settleOneShot, type Attempt, type Mode, type Plan } from './attempt';
import { FIXED_STEP } from './loop';
import type { Ledger, OfferDesk } from './offer-desk';
import { PlayInput } from './play-input';
import type { Progression } from './progression';
import type { Launcher, Navigator } from './screen-flow';

/** The delay timeline is taught in London (part 3); earlier parts are designed around the default sequence. */
const TIMELINE_FROM_WORLD = 3;
/** Pause after the level settles before the result panel slides in. */
const RESULT_DELAY_MS = 450;
/** Missed attempts at a job (this session) before the hint button appears. */
const HINT_AFTER_FAILURES = 2;
/** After this many misses the hint also lays out the whole solution as outlines to copy. */
const SOLUTION_AFTER_FAILURES = 4;
/** Skipping the collapse runs this many extra fixed steps a frame: the same physics, just not watched. */
const SKIP_STEPS_PER_FRAME = 20;
/** The skip button shows once the collapse has had this long to be seen. */
const SKIP_AFTER = 1.2;
/** Replays run at this fraction of real time. */
const REPLAY_SPEED = 0.5;
/** Replay speeds the player can pick (not offered while a clip is being recorded). */
const REPLAY_SPEEDS = [0.25, 0.5, 1] as const;
/** Shared clips are kept short for Shorts and Reels: closer to real time than the slow-motion replay. */
const CLIP_REPLAY_SPEED = 0.8;

export interface PlayDeps {
  readonly canvas: HTMLCanvasElement;
  readonly campaign: Campaign;
  readonly ledger: Ledger;
  readonly access: Progression;
  readonly text: () => ContentText;
  readonly events: EventBus<GameEvents>;
  readonly renderer: Renderer;
  readonly juice: JuiceDirector;
  readonly sound: SoundDirector;
  readonly ui: Ui;
  readonly coach: Coach;
  readonly desk: Pick<OfferDesk, 'canDouble' | 'watchAd'>;
  /** The screens, created after play. */
  readonly nav: () => Navigator;
  readonly buzz: (ms: number) => void;
}

/** A job in play: placing, firing, the detonator, the result and payout, the replay and its shared clip. */
export class PlayController implements Launcher {
  /** Jobs missed in a row this session (not cleared), for offering hints; and which hint is next. */
  private hintIndex = 0;
  /** The hint shows the whole solution as outlines (after enough misses, or once every step was shown). */
  private showSolution = false;
  /** The clip being recorded from a replay, if any. */
  private clip: ClipRecorder | undefined;
  private session: LevelSession | undefined;
  private attempt: Attempt | undefined;
  private time = 0;
  /** The playback speed picked for this replay. */
  private replaySpeed: number = REPLAY_SPEED;
  /** The player asked to skip the rest of the collapse. */
  private skipping = false;
  /** Where every body was one fixed step ago: the renderer draws between that and now. */
  private readonly lastPoses = new Map<string, Pose>();
  /** The charge type the next placement uses. */
  private chargeKind: ChargeKind = 'standard';
  private readonly input: PlayInput;
  /** The mission builder: the draft being edited and the tool in hand. Undefined outside the builder. */
  private editing: { draft: Draft; tool: EditorTool; material: DraftMaterial } | undefined;
  /** What the builder draws: the draft, even before it is a valid mission. */
  private previewSession: LevelSession | undefined;

  constructor(private readonly d: PlayDeps) {
    const { events, sound, ui } = d;
    events.on('explosion', (e) => {
      d.buzz(e.source === 'charge' ? 45 : 30);
      if (this.attempt && !this.attempt.replaying) {
        this.attempt.stats.blasts++;
        if (e.source === 'barrel') this.attempt.stats.barrelsBlown++;
      }
    });
    events.on('carWrecked', () => {
      d.buzz(60);
      if (this.attempt && !this.attempt.replaying) this.attempt.stats.carsWrecked++;
    });
    events.on('protectedDamaged', () => {
      if (this.attempt?.replaying) return;
      sound.denied();
      d.buzz(120);
      ui.toast(T.report.reasons['collateral-damage'], 2200);
    });
    events.on('levelFinished', (e) => this.onFinished(e.result));
    // Taps and drags on the field reach the builder through this; it does nothing outside one.
    new EditorInput(d.canvas, d.renderer, () => this.editing?.tool ?? 'block', (a) => this.applyEdit(a));
    this.input = new PlayInput(d.canvas, d.renderer, sound, ui, d.coach, {
      session: () => this.session,
      replaying: () => this.attempt?.replaying ?? false,
      chargeKind: () => this.chargeKind,
      fire: () => this.fire(),
      detonate: () => this.detonate(),
      refreshHud: () => this.refreshHud(),
      restart: () => this.retry(),
      back: () => d.nav().levels(),
    });
  }

  /** How fast simulated time runs against real time: slower during a replay. */
  get speed(): number {
    return this.attempt?.replaying ? (this.clip ? CLIP_REPLAY_SPEED : this.replaySpeed) : 1;
  }

  /** Ends the job (if any) for a menu screen. */
  leave(): void {
    this.editing = undefined;
    this.previewSession = undefined;
    this.d.renderer.setFocus(FULL_VIEW);
    this.d.sound.setMood('menu');
    this.session = undefined;
    this.attempt = undefined;
    this.skipping = false;
    this.lastPoses.clear();
    this.d.juice.reset();
    this.d.coach.stop();
    this.d.ui.hideReplay();
  }

  /**
   * Another go at the same job. After a fired attempt the charges come back where they were,
   * so the player can nudge one and fire again; retrying before firing clears the field.
   */
  private retry(): void {
    const a = this.attempt;
    if (!a) return;
    this.play(a.level, a.mode, a.plan && a.plan.charges.length > 0 ? { charges: a.plan.charges, assisted: a.assisted } : undefined);
  }

  startLevel(id: string): void {
    const level = this.d.campaign.levels.find((l) => l.id === id);
    if (level) this.play(level, { kind: 'campaign' });
  }

  /** Instant restart: a new session and physics world are cheap to build (FR-10). */
  play(level: LevelDefinition, mode: Mode, restore?: { readonly charges: Plan['charges']; readonly assisted: boolean }): void {
    const { campaign, renderer, ui, coach } = this.d;
    const base = mode.kind === 'daily' ? campaign.levels.find((l) => l.id === mode.baseId) : level;
    const city = campaign.worlds.find((w) => w.world === level.world);
    if (!city || !base) return;
    const progress = this.d.ledger.get();
    const cityLevels = levelsOf(campaign, level.world);
    this.d.nav().enterWorld(level.world);
    this.d.juice.reset();
    ui.hideReplay();
    this.input.reset();
    this.editing = undefined;
    this.previewSession = undefined;
    // Each city runs from dawn (first level) to night (last level).
    renderer.setScene(city.key, cityLevels.length > 1 ? (level.order - 1) / (cityLevels.length - 1) : 0);
    setBlockTheme(activeLook(progress.workshop.owned, progress.workshop.blockTheme, 'block-theme'));
    renderer.setFocus(focusOf(level));
    this.d.sound.setMood('plan', city.key);
    this.hintIndex = 0;
    this.showSolution = false;
    this.skipping = false;
    this.lastPoses.clear();
    this.session = new LevelSession(level, new MatterPhysicsWorld(), this.d.events);
    this.perchBirds(this.session);
    this.attempt = newAttempt(level, mode);
    let restored = 0;
    for (const c of restore?.charges ?? []) {
      if (this.session.placeCharge(c.position, c.delay, c.kind, c.direction).ok) restored++;
    }
    // A layout copied from the hints is still the hints' work on the next go.
    if (restore?.assisted) this.attempt.assisted = true;
    ui.showHud({
      kinds: level.chargeKinds,
      skyInUse: level.dropZones.length > 0 || level.balls.length > 0,
      onFire: () => this.fire(),
      onDetonate: () => this.detonate(),
      onRetry: () => this.retry(),
      onSkip: () => this.skip(),
      onUndo: () => this.undoCharge(),
      onHint: () => this.showHint(),
      onMenu: () => {
        const nav = this.d.nav();
        if (mode.kind === 'campaign') nav.levels();
        else if (mode.kind === 'sandbox') nav.freeSite(level.world, mode.template, mode.variant, mode.traffic);
        else nav.menu();
      },
      onDelay: (chargeId, seconds) => {
        if (this.session?.setChargeDelay(chargeId, seconds).ok) {
          coach.notify('delay');
          this.refreshHud();
        }
      },
      onKind: (kind) => {
        this.chargeKind = kind;
        ui.setChargeKind(kind);
        coach.notify('kind');
        if (kind === 'implosion') ui.toast(T.implosionHint, 3200);
      },
      onHelp: featuresOf(level).length > 0 ? () => this.showFeatureCards(featuresOf(level), false) : undefined,
    });
    this.chargeKind = restore?.charges.at(-1)?.kind ?? level.chargeKinds[0] ?? 'standard';
    ui.setChargeKind(this.chargeKind);
    this.refreshHud();
    if (restored > 0) {
      // The charges are already down: nothing to coach, and the opening hint has been read.
      coach.start([], level.balls.length > 0);
      ui.toast(T.placementKept, 2600);
      return;
    }
    // Anything new in this job gets its card first; the coaching starts once the cards are read.
    const fresh = mode.kind === 'campaign' || mode.kind === 'daily' ? newFeatures(level, progress.seenFeatures) : [];
    if (fresh.length > 0) {
      this.d.ledger.set(markFeaturesSeen(progress, fresh));
      this.showFeatureCards(fresh, true, () => this.begin(level, mode, base.id));
    } else {
      this.begin(level, mode, base.id);
    }
  }

  /** The feature cards for a job: new ones before it starts, all of them from the HUD's "?". */
  private showFeatureCards(ids: readonly FeatureId[], fresh: boolean, then?: () => void): void {
    const cards = ids.map((id) => {
      const c = featureCard(id);
      return { title: c.title[language], text: c.text[language], tip: c.tip[language] };
    });
    this.d.ui.featureCards(cards, fresh, () => then?.());
  }

  /** Coaching or the one-line hint that opens a job. */
  private begin(level: LevelDefinition, mode: Mode, baseId: string): void {
    const { ui, coach } = this.d;
    const progress = this.d.ledger.get();
    const base = { id: baseId };
    // New ideas are coached step by step until the mission is cleared once; otherwise a one-line hint.
    const cleared = (progress.stars[base.id] ?? 0) > 0;
    const tutorial = cleared || mode.kind === 'daily' ? undefined : tutorialFor(level.id, language);
    // A crane fills the top-left sky; its jobs coach from the bottom-left instead.
    coach.start(tutorial ?? [], level.balls.length > 0);
    if (mode.kind === 'sandbox') {
      ui.toast(T.freeSiteModes[mode.variant].hint, 3600);
      if (mode.variant === 'smash') ui.setFireVisible(false);
    } else if (mode.kind === 'shared' && mode.challenge) {
      ui.toast(T.challenge.open(mode.challenge.charges, mode.challenge.collapse, mode.challenge.seconds), 4200);
    } else if (mode.kind === 'daily') {
      const twist = mode.modifier ? `${T.dailyTwists[mode.modifier].rule} ` : '';
      ui.toast(twist + T.dailyRule(level.charges.par), 3600);
    } else if (!tutorial && !cleared) {
      const fallback = level.chargeKinds.includes('bomb')
        ? T.bombHint
        : level.cars.some((c) => c.protected)
          ? T.trainHint
          : level.footprint
            ? T.footprintHint
            : level.blocks.some((b) => b.protected)
              ? T.protectedHint
              : level.cars.length > 0
                ? T.carHint
                : T.placeHint;
      ui.toast(this.d.text().levelHint(level) ?? fallback, 3200);
    }
  }

  /** One fixed step; during a replay, the recorded detonator presses happen at the same step. */
  step(dt: number): void {
    const s = this.session;
    if (!s) return;
    rememberPoses(s, this.lastPoses);
    s.step(dt);
    const a = this.attempt;
    if (a?.replaying && a.plan && s.phase === 'running') {
      const k = Math.round(s.elapsedSinceFire / FIXED_STEP);
      if (a.plan.presses.includes(k)) s.detonateBombs();
    }
  }

  /** Runs the rest of the collapse without showing it. The steps are the same, so the result is too. */
  private skip(): void {
    const s = this.session;
    if (!s || s.phase !== 'running' || this.attempt?.replaying || s.level.instantBlasts || s.liveBombs > 0) return;
    this.skipping = true;
  }

  frame(realDt: number, simDt: number, alpha = 1): void {
    this.time += realDt;
    if (this.skipping) {
      for (let i = 0; i < SKIP_STEPS_PER_FRAME && this.session?.phase === 'running'; i++) this.step(FIXED_STEP);
      if (this.session?.phase !== 'running') this.skipping = false;
    }
    this.d.juice.update(realDt, simDt);
    if (this.session?.phase === 'running') this.refreshHud();
    const placing = this.session?.phase === 'placing';
    this.d.coach.refresh();
    this.d.renderer.draw(this.session ?? (this.editing ? this.previewSession : undefined), this.d.juice, {
      time: this.time,
      // While skipping, steps run faster than frames: there is nothing to draw in between.
      blend: this.skipping ? undefined : { alpha, previous: this.lastPoses },
      coach: this.d.coach.worldMarker,
      kind: this.chargeKind,
      ghost: placing ? this.input.preview : undefined,
      drag: placing ? this.input.drag : undefined,
      selected: placing ? this.input.selected : undefined,
      loupe: placing ? this.input.loupe : undefined,
      solution:
        placing && this.showSolution && this.session
          ? this.session.level.solution.charges.map((c) => ({ position: { x: c.x, y: c.y }, kind: c.kind, delay: c.delay, direction: c.direction }))
          : undefined,
    });
  }

  /** Pigeons on the highest roofs of the job's structure (not on protected buildings). */
  private perchBirds(session: LevelSession): void {
    const roofs: { id: string; x: number; top: number; width: number }[] = [];
    for (const e of session.view()) {
      if (e.kind !== 'block' || e.anchored || e.protected || e.shape.kind !== 'rect' || Math.abs(e.state.angle) > 0.05) continue;
      roofs.push({ id: e.id, x: e.state.position.x, top: e.state.position.y - e.shape.h / 2, width: e.shape.w });
    }
    this.d.juice.perchBirds(roofs);
  }

  /**
   * Hints for a job the player keeps missing: each press points at the next charge
   * of the recorded solution (where, which kind, which delay) and says how to fire.
   */
  private showHint(): void {
    const s = this.session;
    if (!s || s.phase !== 'placing') return;
    // A win from here on is the hints' as much as the player's.
    if (this.attempt && !this.attempt.replaying) this.attempt.assisted = true;
    const sol = s.level.solution;
    const timing = (sol.fireAt > 0 ? T.hint.fireAt(sol.fireAt.toFixed(1)) : '') +
      (sol.detonateAt[0] !== undefined ? T.hint.detonateAt(sol.detonateAt[0].toFixed(1)) : '');
    if (sol.charges.length === 0) {
      this.d.coach.start([{ text: T.hint.fireOnly + timing, highlight: { selector: '.fire-btn' }, until: 'fired' }], s.level.balls.length > 0);
      return;
    }
    const n = this.hintIndex % sol.charges.length;
    this.hintIndex++;
    // Still stuck: lay the whole solution out as outlines to copy.
    if (this.hintIndex > sol.charges.length || this.failuresOn(s.level.id) >= SOLUTION_AFTER_FAILURES) {
      if (!this.showSolution) this.d.ui.toast(T.hint.solution, 2600);
      this.showSolution = true;
    }
    const c = sol.charges[n];
    if (!c) return;
    const delay = c.delay !== undefined && c.delay > 0 ? T.hint.delay(Math.round(c.delay * 1000)) : '';
    this.d.coach.start(
      [{ text: T.hint.place(n + 1, sol.charges.length, T.chargeKinds[c.kind].toLowerCase(), delay) + (n === sol.charges.length - 1 ? timing : ''), highlight: { world: { x: c.x, y: c.y }, radius: 26 }, until: 'placed', count: s.charges.length + 1 }],
      s.level.balls.length > 0,
    );
  }

  /** Failures in a row on a campaign level, from the save, so they count across launches. */
  private failuresOn(levelId: string): number {
    return this.d.ledger.get().stuck[levelId] ?? 0;
  }

  /** Takes back the most recently placed charge. */
  private undoCharge(): void {
    const s = this.session;
    const last = s?.charges[s.charges.length - 1];
    if (!s || !last || s.phase !== 'placing') return;
    s.removeCharge(last.id);
    this.refreshHud();
  }

  private fire(): void {
    const s = this.session;
    if (s && this.attempt && s.phase === 'placing') {
      this.attempt.plan = {
        charges: s.charges.map((c) => ({ position: c.position, delay: c.delay, kind: c.kind, direction: c.direction })),
        fireSteps: Math.round(s.clock / FIXED_STEP),
        presses: [],
      };
    }
    if (this.session?.fire().ok) {
      this.d.coach.notify('fired');
      this.d.sound.fuse();
      this.d.sound.setMood('tension');
      this.closeInOn(s?.level);
      this.d.ui.setFireVisible(false);
      this.refreshHud();
    }
  }

  /** Once the charges are fired the zones no longer matter: the camera closes in on the structure. */
  private closeInOn(level: LevelDefinition | undefined): void {
    if (!level || this.d.ledger.get().settings.reducedMotion) return;
    this.d.renderer.setAction(actionOf(level));
  }

  /** The detonator: sets off every falling bomb now, and remembers when for the replay. */
  private detonate(): void {
    const s = this.session;
    if (!s || s.phase !== 'running' || this.attempt?.replaying) return;
    if (s.detonateBombs() === 0) return;
    this.attempt?.plan?.presses.push(Math.round(s.elapsedSinceFire / FIXED_STEP));
    this.d.coach.notify('detonated');
  }

  /** Re-simulates the attempt from its recorded plan and shows the collapse again in slow motion. */
  private replay(): void {
    const a = this.attempt;
    if (!a?.plan) return;
    this.d.juice.reset();
    this.skipping = false;
    this.lastPoses.clear();
    const session = new LevelSession(a.level, new MatterPhysicsWorld(), this.d.events);
    for (const c of a.plan.charges) session.placeCharge(c.position, c.delay, c.kind, c.direction);
    // Cars cruise while placing, so fast-forward to the exact step the player fired on.
    for (let i = 0; i < a.plan.fireSteps; i++) session.step(FIXED_STEP);
    this.perchBirds(session);
    session.fire();
    this.d.renderer.setFocus(focusOf(a.level));
    this.closeInOn(a.level);
    this.session = session;
    this.attempt = { ...a, replaying: true };
    this.d.ui.hideScreen();
    this.replaySpeed = REPLAY_SPEED;
    this.d.ui.showReplay(() => this.endReplay(false), this.clip ? undefined : {
      options: REPLAY_SPEEDS,
      current: this.replaySpeed,
      onPick: (v) => (this.replaySpeed = v),
    });
  }

  /** `complete`: the replay ran to the end (rather than being skipped). */
  private endReplay(complete: boolean): void {
    const a = this.attempt;
    if (!a?.replaying) return;
    this.attempt = { ...a, replaying: false };
    this.d.ui.hideReplay();
    const clip = this.clip;
    this.clip = undefined;
    if (clip) void this.deliverClip(clip, complete);
    a.report?.();
  }

  /** Records the replay as a vertical clip, then offers it to the share sheet. */
  private recordClip(): void {
    const a = this.attempt;
    if (!a?.plan || !a.result || this.clip) return;
    if (!ClipRecorder.supported()) {
      this.d.ui.toast(T.clip.unsupported);
      return;
    }
    const pct = Math.round(a.result.collapseRatio * 100);
    const world = this.d.campaign.worlds.find((w) => w.world === a.level.world);
    const place = world ? this.d.text().city(world) : '';
    const mode = a.mode;
    const sandbox = mode.kind === 'sandbox';
    const template = mode.kind === 'sandbox' ? SANDBOX_TEMPLATES.find((t) => t.id === mode.template) : undefined;
    this.clip = new ClipRecorder(this.d.canvas, {
      title: sandbox
        ? `${T.freeSite} · ${template?.name[language] ?? ''} · ${place}`
        : `${place} ${String(a.level.order).padStart(2, '0')} · ${this.displayName(a.level)}`,
      stamp: sandbox
        ? T.clip.sandbox(pct)
        : a.result.cleared
          ? T.clip.win(pct)
          : T.clip.fails[a.result.failure ?? 'target-standing'],
      tone: sandbox || a.result.cleared ? 'win' : 'fail',
    }, () => this.d.renderer.visibleWorld());
    this.replay();
    this.clip.start(this.d.sound.captureStream());
    this.d.ui.toast(T.clip.recording, 1600);
  }

  private async deliverClip(clip: ClipRecorder, complete: boolean): Promise<void> {
    const blob = await clip.stop();
    if (!complete) return;
    if (!blob) {
      this.d.ui.toast(T.clip.failed);
      return;
    }
    const outcome = await shareClip(blob, `fuse-and-fall-${Date.now()}.${clip.extension}`, T.clip.shareTitle);
    if (outcome === 'failed') this.d.ui.toast(T.clip.failed);
    else if (outcome === 'saved') this.d.ui.toast(T.clip.saved);
  }

  private onFinished(result: LevelResult): void {
    const session = this.session;
    const attempt = this.attempt;
    if (!session || !attempt) return;
    const { ui, ledger } = this.d;
    this.d.sound.setMood('result');
    // The HUD is refreshed while the job runs; once more now, so nothing of the run (Skip) is left showing.
    this.refreshHud();
    if (attempt.replaying) {
      window.setTimeout(() => this.endReplay(true), RESULT_DELAY_MS * 2);
      return;
    }
    attempt.result = result;
    // Nothing left to coach once the job is over; a card left up would cover the report.
    this.d.coach.stop();
    if (attempt.mode.kind === 'editor') {
      // A test run of a mission being built: a win makes its charges the solution and its code is ready to share.
      const draft = attempt.mode.draft;
      if (result.cleared && attempt.plan) {
        const solution = attempt.plan.charges.map((c) => ({
          x: c.position.x,
          y: c.position.y,
          delay: c.delay,
          kind: c.kind,
          direction: c.direction,
        }));
        const built = draftToLevel(draft, solution, { id: SHARED_ID, name: T.editor.name, world: attempt.level.world, budget: solution.length });
        attempt.report = () => {
          if (!built.ok) {
            this.d.ui.toast(T.editor.problems.invalid);
            return;
          }
          void encodeLevel(built.value).then((code) =>
            this.d.ui.showCode(code, {
              onCopy: () => void this.copyText(code),
              onEdit: () => this.openEditor(draft),
              onMenu: () => this.d.nav().menu(),
            }),
          );
        };
      } else {
        attempt.report = () =>
          ui.freeSiteDone(
            result,
            {
              onReset: () => this.retry(),
              onReplay: () => this.replay(),
              onShare: () => this.recordClip(),
              onSetup: () => this.openEditor(draft),
            },
            undefined,
          );
      }
      window.setTimeout(() => {
        if (this.session === session) attempt.report?.();
      }, RESULT_DELAY_MS);
      return;
    }
    if (attempt.mode.kind === 'shared') {
      // A pasted mission: its result is shown, but nothing is saved or paid. A challenge is judged.
      const challenge = attempt.mode.challenge;
      const verdict = challenge && { challenge, verdict: judgeChallenge(challenge, result) };
      attempt.report = () =>
        this.d.ui.freeSiteDone(
          result,
          {
            onReset: () => this.retry(),
            onReplay: () => this.replay(),
            onShare: () => this.recordClip(),
            onSetup: () => this.d.nav().menu(),
            // Won: send the mission back with this result, for the next one to beat.
            onChallenge: result.cleared ? () => void this.copyCode(attempt.level, challengeOf(result)) : undefined,
          },
          undefined,
          verdict,
        );
      window.setTimeout(() => {
        if (this.session === session) attempt.report?.();
      }, RESULT_DELAY_MS);
      return;
    }
    if (attempt.mode.kind === 'sandbox') {
      const mode = attempt.mode;
      let record: { best: number; isNew: boolean } | undefined;
      if (mode.variant === 'one-shot') {
        const settled = settleOneShot(ledger.get(), mode.template, result);
        ledger.set(settled.progress);
        record = { best: settled.best, isNew: settled.isNew };
      }
      attempt.report = () =>
        ui.freeSiteDone(
          result,
          {
            onReset: () => this.retry(),
            onReplay: () => this.replay(),
            onShare: () => this.recordClip(),
            onSetup: () => this.d.nav().freeSite(attempt.level.world, mode.template, mode.variant, mode.traffic),
          },
          record,
        );
      window.setTimeout(() => {
        if (this.session === session) attempt.report?.();
      }, RESULT_DELAY_MS);
      return;
    }
    const level = attempt.level;
    const job = settleJob(ledger.get(), this.d.campaign, attempt, result, new Date());
    ledger.set(job.progress);
    // The booked result: a hint-assisted win shows the stars it earned.
    const booked = job.result;

    const daily = attempt.mode.kind === 'daily';
    const next = daily ? undefined : this.d.access.nextLevel(level);
    const cityDone = levelsOf(this.d.campaign, level.world).every((l) => (job.progress.stars[l.id] ?? 0) > 0);
    const lastInCity = !daily && next === undefined;
    const world = this.d.campaign.worlds.find((w) => w.world === level.world);
    const city = world ? this.d.text().city(world) : '';
    const nav = this.d.nav();
    // Scrap just earned may have bought something new: the report points the way to the workshop.
    const pick = newlyAffordable(
      job.progress.workshop.owned,
      job.progress.workshop.seen,
      job.progress.wallet.balance,
      (w) => this.d.access.worldStatus(w).kind === 'open',
    )[0];
    attempt.report = () =>
      ui.report(
        booked,
        {
          city: daily ? T.dailyTitle : city,
          order: level.order,
          par: level.charges.par,
          bonusCollapse: level.bonusCollapse,
          best: Math.max(job.previousBest, booked.score),
          newBest: booked.score > job.previousBest,
          cityComplete: lastInCity && cityDone,
          payout: job.payout,
          unpaid: job.unpaid,
          assisted: attempt.assisted && booked.cleared,
          promotedTo: job.promotedTo,
          // A rewarded ad can double what the job paid, while today's ads last.
          onDouble: this.d.desk.canDouble(job.payout.total)
            ? () => void this.d.desk.watchAd(job.payout.total).then((ok) => ok && attempt.report?.())
            : undefined,
          workshopPick: pick && { name: pick.name[language], cost: pick.cost, onOpen: () => nav.workshop() },
          mastery: level.mastery,
          showScore: daily,
          // A daily is one of the campaign's jobs: its lot is that job's lot.
          renewal: booked.cleared && world ? { city: world.key, levelId: attempt.mode.kind === 'daily' ? attempt.mode.baseId : level.id } : undefined,
        },
        {
          // A won job's code carries the result: whoever pastes it plays to beat it.
          onCopy: () => void this.copyCode(level, booked.cleared && !attempt.assisted ? challengeOf(booked) : undefined),
          onRetry: () => this.retry(),
          onReplay: () => this.replay(),
          onShare: () => this.recordClip(),
          onNext: daily
            ? () => nav.menu()
            : !result.cleared
              ? undefined
              : next && this.d.access.levelUnlocked(next.id)
                ? () => this.startLevel(next.id)
                : lastInCity
                  ? () => nav.cities()
                  : undefined,
          nextLabel: daily ? T.menu : lastInCity ? T.cities : T.next,
          onLevels: () => (daily ? nav.menu() : nav.levels()),
        },
      );
    window.setTimeout(() => {
      if (this.session !== session) return;
      attempt.report?.();
      if (job.earned.length > 0) {
        ui.toast(T.achievementUnlocked(job.earned.map((a) => T.achievements[a.id].title).join(' · ')), 3200);
      }
      if (job.finishedContracts.length > 0) {
        window.setTimeout(() => this.contractsToast(job.finishedContracts), job.earned.length > 0 ? 3400 : 0);
      }
    }, RESULT_DELAY_MS);
  }

  private contractsToast(finished: readonly ContractDef[]): void {
    const names = finished.map((c) => T.contracts.kinds[c.kind](c.goal)).join(' · ');
    this.d.ui.toast(T.contracts.finished(names, finished.reduce((sum, c) => sum + c.reward, 0)), 3200);
  }

  /** A daily mission shows its base mission's name. */
  private displayName(level: LevelDefinition): string {
    const mode = this.attempt?.mode;
    const base = mode?.kind === 'daily' ? this.d.campaign.levels.find((l) => l.id === mode.baseId) : undefined;
    return this.d.text().levelName(base ?? level);
  }

  /** Opens the mission builder on the field, with a draft (empty unless one is passed in). */
  openEditor(draft: Draft = emptyDraft()): void {
    this.session = undefined;
    this.attempt = undefined;
    this.editing = { draft, tool: 'block', material: 'wood' };
    this.lastPoses.clear();
    this.previewSession = new LevelSession(previewLevel(draft), new MatterPhysicsWorld(), new EventBus<GameEvents>());
    this.d.juice.reset();
    this.d.coach.stop();
    this.d.ui.hideReplay();
    this.d.ui.hideScreen();
    this.d.renderer.setFocus(FULL_VIEW);
    this.d.sound.setMood('plan');
    this.showEditorBar();
  }

  /** The builder parts bought in the workshop: brick and glass blocks, barrels. */
  private builderOwns(part: string): boolean {
    return this.d.ledger.get().workshop.owned.includes(builderItemId(part));
  }

  private showEditorBar(): void {
    const e = this.editing;
    if (!e) return;
    const materials = DRAFT_MATERIALS.filter((m) => BASIC_MATERIALS.includes(m) || this.builderOwns(m));
    this.d.ui.showEditor({
      tool: e.tool,
      material: e.material,
      blocks: e.draft.blocks.length,
      zones: e.draft.zones.length,
      barrels: e.draft.barrels.length,
      hasBarrels: this.builderOwns('barrel'),
      onTool: (tool) => {
        if (tool === 'barrel' && !this.builderOwns('barrel')) {
          this.d.sound.denied();
          this.d.ui.toast(T.editor.inWorkshop, 2600);
          return;
        }
        if (this.editing) this.editing = { ...this.editing, tool };
        this.showEditorBar();
      },
      onMaterial: () => {
        if (!this.editing) return;
        const next = materials[(materials.indexOf(this.editing.material) + 1) % materials.length] ?? 'wood';
        this.editing = { ...this.editing, material: next };
        // The first press after only the basics: say where the others are.
        if (materials.length === BASIC_MATERIALS.length && next === materials[0]) this.d.ui.toast(T.editor.moreInWorkshop, 2400);
        this.showEditorBar();
      },
      onTest: () => this.testDraft(),
      onBack: () => this.d.nav().menu(),
    });
  }

  /** A tap or drag in the builder: a block, a zone or a removal, if the draft's rules allow it. */
  private applyEdit(a: EditAction): void {
    const e = this.editing;
    if (!e) return;
    let draft = e.draft;
    if (a.type === 'remove') draft = removeAt(draft, a.at);
    else if (a.type === 'barrel') {
      const r = addBarrel(draft, a.at);
      if (!r.ok) return this.d.ui.toast(T.editor.errors[r.error]);
      draft = r.value;
    } else if (a.type === 'zone') {
      const r = addZone(draft, a.rect);
      if (!r.ok) return this.d.ui.toast(T.editor.errors[r.error]);
      draft = r.value;
    } else {
      const r = addBlock(draft, blockAt(a.kind, a.at, e.material));
      if (!r.ok) return this.d.ui.toast(T.editor.errors[r.error]);
      draft = r.value;
    }
    this.editing = { ...e, draft };
    this.previewSession = new LevelSession(previewLevel(draft), new MatterPhysicsWorld(), new EventBus<GameEvents>());
    this.showEditorBar();
  }

  /** A test run: the draft as a mission with a generous charge budget. The first zone's centre is a placeholder solution. */
  private testDraft(): void {
    const e = this.editing;
    if (!e) return;
    const problem = draftProblem(e.draft);
    if (problem) {
      this.d.ui.toast(T.editor.problems[problem]);
      return;
    }
    const zone = e.draft.zones[0];
    const world = this.d.campaign.worlds.at(-1);
    if (!zone || !world) return;
    const built = draftToLevel(
      e.draft,
      [{ x: zone.x + zone.w / 2, y: zone.y + zone.h / 2, delay: undefined, kind: 'standard' }],
      { id: SHARED_ID, name: T.editor.name, world: world.world, budget: 3 },
    );
    if (!built.ok) {
      this.d.ui.toast(T.editor.problems.invalid);
      return;
    }
    this.editing = undefined;
    this.previewSession = undefined;
    this.play(built.value, { kind: 'editor', draft: e.draft });
  }

  /** Pasted missions open in the builder, so a friend's mission can be changed and shared again. */
  editFrom(level: LevelDefinition): boolean {
    const draft = levelToDraft(level);
    if (!draft.ok) return false;
    this.openEditor(draft.value);
    return true;
  }

  /** Copies any text (a mission code) to the clipboard. */
  private async copyText(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      this.d.ui.toast(T.shareCode.copied);
    } catch {
      this.d.ui.toast(T.shareCode.failed);
    }
  }

  /** The mission as a code on the clipboard: whoever pastes it can play this mission, and try to beat `challenge`. */
  private async copyCode(level: LevelDefinition, challenge?: Challenge): Promise<void> {
    try {
      const code = await encodeLevel(level, challenge);
      const base = linkBase();
      // A link opens straight into the mission; the code inside it still pastes like a bare code.
      await navigator.clipboard.writeText(base ? missionLink(base, code) : code);
      this.d.ui.toast(challenge ? T.challenge.copied(challenge.charges, challenge.collapse) : T.shareCode.copied, 2600);
    } catch {
      this.d.ui.toast(T.shareCode.failed);
    }
  }

  private refreshHud(): void {
    const s = this.session;
    if (!s) return;
    const { ui } = this.d;
    ui.updateHud({
      levelOrder: s.level.order,
      levelName: this.displayName(s.level),
      chargesUsed: s.charges.length,
      protectedTotal: s.protectedTotal,
      // Smash play has no charge budget to show.
      chargesMax: s.level.instantBlasts ? 0 : s.level.charges.max,
      par: s.level.instantBlasts ? 0 : s.level.charges.par,
      targetsLeft: s.targetsRemaining,
      showTargets: s.level.blocks.some((b) => b.target) || s.level.cars.some((c) => c.target),
      // With a wrecking ball on site, Fire also releases the crane, so it needs no charge.
      canFire: s.phase === 'placing' && (s.charges.length > 0 || s.level.balls.length > 0),
      canUndo: s.phase === 'placing' && s.charges.length > 0 && !this.attempt?.replaying,
      hintAvailable: s.phase === 'placing' && this.attempt?.mode.kind === 'campaign' && this.failuresOn(s.level.id) >= HINT_AFTER_FAILURES,
      // Bombs wait for the detonator, and smash play never ends: neither can be skipped.
      canSkip:
        s.phase === 'running' &&
        !this.skipping &&
        !this.attempt?.replaying &&
        !s.level.instantBlasts &&
        s.liveBombs === 0 &&
        s.elapsedSinceFire >= SKIP_AFTER,
    });
    ui.setDetonateVisible(s.phase === 'running' && s.liveBombs > 0 && !this.attempt?.replaying);
    const stock = s.level.charges.stock;
    ui.setKindCounts(stock && s.phase === 'placing' ? Object.fromEntries(s.level.chargeKinds.map((k) => [k, s.stockLeft(k)])) : undefined);
    ui.updateTimeline(
      s.charges.map((c, i) => ({ id: c.id, label: i + 1, delay: c.delay })),
      s.phase === 'placing' && (s.level.world >= TIMELINE_FROM_WORLD || this.attempt?.mode.kind === 'sandbox'),
    );
  }
}

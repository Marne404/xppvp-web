// Anonymous play stats of Skyfall.io (ByteBrew, CrazyGames' analytics partner;
// bytebrew.js = npm bytebrew-web-sdk 1.0.1, MIT, unchanged).
// It runs next to the game, not inside it: so it also sees the loading, a game
// that hangs or crashes, and the moment a player leaves. The game
// (scripts/stats.gd) adds its own events and tells once a second what is going
// on (ctx). Every event and what it answers: ANALYTICS.md.
//
// Sends only when: both keys below are set, the CrazyGames SDK says it runs on
// crazygames.com, and the player has not switched the stats off.
// Names and values: letters, digits and "_" only (ByteBrew drops the rest).
window.XPStats = (function () {
	// ByteBrew dashboard > the game > Game Settings > Web app keys
	const APP_ID = '';
	const APP_KEY = '';

	const LIVE = 'xp_live'; // the running session's last sign of life
	const BYE = 'xp_bye'; // the last session that ended with a goodbye (its start time)
	const WHO = 'xp_who'; // visits, first and last day
	const ALIVE = [10, 30, 60, 120, 180, 300, 420, 600, 900, 1200, 1800, 2700, 3600, 5400, 7200];
	const MAX_ERRORS = 8;
	const t0 = Date.now();
	let sdk = null;
	let version = '';
	let bb = null;
	let state = APP_ID && APP_KEY ? 'wait' : 'off'; // wait (for the SDK: events queue up), loading (ByteBrew's script), on, off
	let queue = [];
	let ctx = {}; // what the game said last
	let phase = 'page'; // page, sdk, engine, files, ready
	let dev = 'desktop';
	let active = 0; // s the page was visible
	let aliveAt = 0;
	let hiddenAt = 0;
	let hiddenSent = 0;
	let left = false;
	let lost = false; // the WebGL context is gone
	let lastTick = Date.now();
	let errors = {};
	let errorCount = 0;
	let who = { n: 0, first: 0, last: 0 };
	let crashed = null; // the last session, when it ended without a goodbye

	const safe = (fn, fb) => { try { return fn(); } catch (e) { return fb; } };
	const get = (k) => safe(() => JSON.parse(localStorage.getItem(k) || 'null'), null);
	const put = (k, v) => safe(() => localStorage.setItem(k, JSON.stringify(v)));
	const clean = (v, max) => {
		if (v === true) return '1';
		if (v === false) return '0';
		if (typeof v === 'number') v = Math.round(v);
		return String(v).replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+(?=.)|_+$/g, '').slice(0, max || 60);
	};
	// seconds as a sortable bucket
	const bucket = (s) => {
		const steps = [[10, '00_0_10s'], [30, '01_10_30s'], [60, '02_30_60s'], [120, '03_1_2m'], [300, '04_2_5m'], [600, '05_5_10m'],
			[1200, '06_10_20m'], [1800, '07_20_30m'], [3600, '08_30_60m'], [1e12, '09_60m_up']];
		return steps.find((x) => s < x[0])[1];
	};
	const days = (from, to) => Math.max(0, Math.floor((to - from) / 86400000));
	const num = (k) => Number(ctx[k]) || 0;
	const heap = () => safe(() => Math.round(performance.memory.usedJSHeapSize / 1048576), 0) || 0;

	// --- sending ---------------------------------------------------------------
	// On every event: the device, a first visit or not, seconds since the
	// page opened (and as a bucket), so that everything can be split by them.
	function send(name, params) {
		if (state === 'off') return;
		const p = { dev, new: who.n <= 1 ? '1' : '0', sec: clean((Date.now() - t0) / 1000), at: bucket((Date.now() - t0) / 1000) };
		for (const k in params || {}) p[clean(k)] = clean(params[k]);
		if (state === 'on') safe(() => bb.newCustomEvent(clean(name), p));
		else if (queue.length < 200) queue.push([clean(name), p]);
	}

	function keys() { return APP_ID !== '' && APP_KEY !== ''; }
	function allowed() { return safe(() => window.CGBridge.dataGet('stats_ok'), null) !== '0'; }

	function start() {
		if (!keys() || !allowed() || !sdk || sdk.environment !== 'crazygames') {
			state = 'off';
			queue = [];
			return;
		}
		if (bb) {
			state = 'on';
			safe(() => bb.restartTracking());
			return;
		}
		if (state === 'loading' || state === 'on') return;
		state = 'loading';
		const s = document.createElement('script');
		s.src = 'bytebrew.js';
		s.async = true;
		s.onload = () => {
			try {
				const B = (window.ByteBrewSDK && window.ByteBrewSDK.ByteBrew) || window.ByteBrew;
				B.initializeByteBrew(APP_ID, APP_KEY, version);
				bb = B;
				flush(0);
			} catch (e) {
				state = 'off';
				queue = [];
			}
		};
		s.onerror = () => { state = 'off'; queue = []; };
		document.head.appendChild(s);
	}

	// (ByteBrew takes events only once its own first request came back)
	function flush(tries) {
		if (state !== 'loading') return;
		if (!safe(() => bb.isByteBrewInitialized(), false) && tries < 60) {
			setTimeout(() => flush(tries + 1), 250);
			return;
		}
		state = 'on';
		queue.splice(0).forEach(([n, p]) => safe(() => bb.newCustomEvent(n, p)));
	}

	// --- the session ------------------------------------------------------------
	// What is going on, on leaving, crashing and on every sign of life.
	function snapshot() {
		return {
			phase, place: ctx.place || 'none', step: ctx.step || '00_none', last: ctx.last || 'none', win: ctx.win || 'none', map: ctx.map === undefined ? 'none' : ctx.map,
			life: num('life'), life_sec: num('life_sec'), upgrade: num('upgrade'), kills: num('kills'), deaths: num('deaths'), dry: num('dry'), streak: num('streak'),
			since_death: num('since_death'), idle: num('idle'), fps: num('fps'), quality: num('quality'), touch: num('touch'), act: bucket(active), act_sec: active,
		};
	}

	// The likeliest reason why somebody leaves here, the most telling first.
	function why() {
		if (lost) return 'graphics_lost';
		if (phase !== 'ready') return portrait() ? 'loading_portrait' : 'loading';
		if (portrait()) return 'portrait';
		if (num('ad')) return 'in_ad';
		if (ctx.ad_ago !== undefined && num('ad_ago') < 15) return 'after_ad';
		if (!num('life')) return ctx.win && ctx.win !== 'none' ? 'never_fought_window_' + ctx.win : 'never_fought';
		if (num('fps') > 0 && num('fps') < 22) return 'lag';
		if (ctx.teach !== undefined && num('teach') >= 0 && ctx.place !== 'lobby') return 'tutorial_' + num('teach');
		if (ctx.place === 'dead') return num('dry') >= 3 ? 'dead_again_and_again' : num('life_sec') < 20 ? 'dead_at_once' : 'dead';
		if (ctx.win && ctx.win !== 'none') return 'window_' + ctx.win;
		if (ctx.place === 'change') return 'map_change';
		if (ctx.place === 'won') return 'after_win';
		if (ctx.place === 'jump') return 'in_jump';
		if (num('idle') > 60) return 'idle';
		if (ctx.place === 'lobby') return 'lobby';
		if (num('since_death') > 0 && num('since_death') < 15) return 'just_back';
		return 'fighting';
	}

	function portrait() {
		return safe(() => window.matchMedia('(orientation: portrait) and (pointer: coarse)').matches, false);
	}

	// (and the whole session in numbers: kills, deaths, clicks, seconds in the lobby ...; the map he leaves, since when he is
	// there, whether he wanted it, kills and deaths and when, what he got there and what happened; every part of the aim
	// help; the device, how fast it ran and how it is set)
	function leave(how) {
		send('leave', Object.assign({ how, why: why(), help: num('help') }, snapshot()));
		if (ctx.sum) send('total', Object.assign({ how, act_sec: active }, ctx.sum));
		if (ctx.here && ctx.here.map !== undefined) send('leave_map', Object.assign({ how }, ctx.here));
		if (ctx.aim) send('leave_aim', Object.assign({ how }, ctx.aim));
		if (ctx.device) send('leave_device', Object.assign({ how, act_sec: active, heap: heap() }, ctx.device));
	}

	function beat(end) {
		put(LIVE, Object.assign(snapshot(), { t: Date.now(), t0, ver: version, dev, why: why(), hid: document.hidden ? 1 : 0, heap: heap(), end: end ? 1 : 0 }));
	}

	// A session whose record was never closed while no tab holds its lock:
	// the page died (a crash, the phone took its memory). A page that just
	// crashed may hold its lock for some seconds more, and another tab may
	// still be playing: then it is decided when the lock gets free.
	function lastSession() {
		const r = get(LIVE);
		const check = () => { if (r && r.t && !r.end && get(BYE) !== r.t0) crashed = r; };
		if (!(navigator.locks && navigator.locks.request)) { check(); beat(false); return Promise.resolve(); }
		let free = false;
		const mine = () => {
			safe(() => navigator.locks.request(LIVE, () => {
				if (!free) { check(); reportCrash(); }
				return new Promise(() => {}); // (held as long as this page lives)
			}));
			beat(false);
		};
		return Promise.race([
			navigator.locks.request(LIVE, { ifAvailable: true }, (lock) => { if (lock) { free = true; check(); } }).then(mine),
			new Promise((ok) => setTimeout(ok, 500)),
		]).catch(() => {});
	}

	function reportCrash() {
		if (!crashed) return;
		const r = crashed;
		crashed = null;
		const p = { type: r.hid ? 'background' : 'visible', ago_min: (Date.now() - r.t) / 60000, sec: (r.t - r.t0) / 1000, at: bucket((r.t - r.t0) / 1000) };
		for (const k of ['ver', 'phase', 'place', 'step', 'last', 'win', 'why', 'map', 'life', 'upgrade', 'fps', 'quality', 'heap']) p[k] = r[k];
		send('crash', p);
	}

	function error(kind, msg) {
		const m = clean(msg, 90) || 'unknown';
		const key = kind + m.slice(0, 50);
		errors[key] = (errors[key] || 0) + 1;
		if (errors[key] > 1 || errorCount >= MAX_ERRORS) return;
		errorCount += 1;
		send('error', { kind, msg: m, phase, place: ctx.place || 'none', last: ctx.last || 'none', step: ctx.step || '00_none' });
	}

	// --- watching ----------------------------------------------------------------
	window.addEventListener('error', (e) => {
		if (e.message) error('js', e.message + ' ' + String(e.filename || '').split('/').pop() + ' ' + (e.lineno || ''));
		else if (e.target && e.target.src) error('file', String(e.target.src).split('/').pop());
	}, true);
	window.addEventListener('unhandledrejection', (e) => error('promise', (e.reason && e.reason.message) || e.reason));
	document.addEventListener('webglcontextlost', () => {
		lost = true;
		send('gfx_lost', snapshot());
		beat(false);
	}, true);
	document.addEventListener('visibilitychange', () => {
		if (left) return; // (comes once more after pagehide: the session is closed already)
		if (document.hidden) {
			hiddenAt = Date.now();
			beat(false);
			// (phones often never say goodbye: hiding is the last sure moment)
			if (Date.now() - hiddenSent > 60000) {
				hiddenSent = Date.now();
				leave('hidden');
			}
		} else if (hiddenAt) {
			send('back', { away: bucket((Date.now() - hiddenAt) / 1000), away_sec: (Date.now() - hiddenAt) / 1000 });
			hiddenAt = 0;
			lastTick = Date.now();
			beat(false);
		}
	});
	// (ByteBrew's SDK ends its session on beforeunload and takes nothing after
	// that: this listener is there first. A frame that the site takes away,
	// and iPhones, only get pagehide.)
	const bye = () => {
		if (left) return;
		left = true;
		leave(hiddenAt ? 'closed_hidden' : 'closed');
		beat(true);
		put(BYE, t0);
	};
	window.addEventListener('beforeunload', () => {
		bye();
		setTimeout(() => { left = false; }, 5000); // (still here: it was no goodbye)
	});
	window.addEventListener('pagehide', bye);
	window.addEventListener('pageshow', (e) => { if (e.persisted) { left = false; beat(false); } });
	setInterval(() => {
		const now = Date.now();
		const gap = now - lastTick;
		lastTick = now;
		if (document.hidden || left) return;
		// (the page stood still although it was visible: the game hangs)
		if (gap > 4000 && phase === 'ready') send('hang', { len: bucket(gap / 1000), len_sec: gap / 1000, place: ctx.place || 'none', map: ctx.map === undefined ? 'none' : ctx.map, last: ctx.last || 'none' });
		active += Math.min(gap, 2000) / 1000;
		while (aliveAt < ALIVE.length && active >= ALIVE[aliveAt]) {
			const s = ALIVE[aliveAt];
			const id = String(aliveAt).padStart(2, '0') + '_' + (s < 60 ? s + 's' : s / 60 + 'm');
			aliveAt += 1;
			send('alive', Object.assign({ id, heap: heap() }, snapshot()));
		}
		if (Math.floor(active) % 5 === 0) beat(false);
	}, 1000);

	// The frame gets another shape: full screen, a turned phone.
	document.addEventListener('fullscreenchange', () => send('fullscreen', { on: !!document.fullscreenElement, place: ctx.place || 'none' }));
	let wide = innerWidth > innerHeight;
	window.addEventListener('resize', () => {
		const now = innerWidth > innerHeight;
		if (now !== wide) send('turned', { to: now ? 'landscape' : 'portrait', place: ctx.place || 'none' });
		wide = now;
	});
	// The mouse is free again although nobody asked for it (Esc, another window).
	document.addEventListener('pointerlockchange', () => { if (!document.pointerLockElement && ctx.place === 'fight' && !document.hidden) send('mouse_free', { life_sec: num('life_sec') }); });

	// Phones start the game upright: how many turn it, and how fast.
	function watchRotate() {
		if (!portrait()) return;
		const from = Date.now();
		send('rotate', { id: '1_asked', phase });
		const t = setInterval(() => {
			if (portrait()) return;
			clearInterval(t);
			send('rotate', { id: '2_turned', phase, took: (Date.now() - from) / 1000 });
		}, 300);
	}

	// --- for the page and the game -------------------------------------------------
	return {
		// The SDK is there (or not: then nothing is ever sent).
		async init(theSdk, ver) {
			sdk = theSdk;
			version = ver;
			if (!keys()) return;
			dev = safe(() => window.CGBridge.deviceType(), 'desktop');
			const w = get(WHO) || { n: 0, first: Date.now(), last: 0 };
			who = { n: w.n + 1, first: w.first, last: w.last };
			put(WHO, { n: who.n, first: who.first, last: Date.now() });
			const last = lastSession(); // (reads the old record before load() writes a new one)
			this.load('sdk');
			await last;
			start();
			const nav = navigator;
			const sys = safe(() => sdk.user.systemInfo, null) || {};
			send('visit', {
				n: who.n > 20 ? '20_up' : String(who.n).padStart(2, '0'), days: days(who.first, Date.now()), since: who.last ? days(who.last, Date.now()) : 'first',
				os: safe(() => sys.os.name, '') || 'unknown', browser: safe(() => sys.browser.name, '') || 'unknown', lang: (nav.language || 'xx').slice(0, 2),
				orient: innerHeight > innerWidth ? 'portrait' : 'landscape', size: innerWidth < 700 ? '1_small' : innerWidth < 1100 ? '2_medium' : '3_large', dpr: Math.round((window.devicePixelRatio || 1) * 10),
				hour: new Date().getHours(), wday: new Date().getDay(), frame: window.top !== window, pointer: safe(() => (window.matchMedia('(pointer: coarse)').matches ? 'coarse' : 'fine'), ''),
				cores: nav.hardwareConcurrency || 0, ram: nav.deviceMemory || 0, net: safe(() => nav.connection.effectiveType, '') || 'unknown',
			});
			reportCrash();
			watchRotate();
		},
		// A step of the loading is reached: sdk, engine, files, ready.
		load(id) {
			const order = ['page', 'sdk', 'engine', 'files', 'ready'];
			if (order.indexOf(id) <= order.indexOf(phase)) return;
			phase = id;
			send('load', { id: order.indexOf(id) + '_' + id, ms: Date.now() - t0, orient: portrait() ? 'portrait' : 'landscape' });
			beat(false);
		},
		fail(msg) { error('start', msg); },
		// Godot's own error lines (script errors too)
		engineError(line) { if (/ERROR/.test(line)) error('godot', line.replace(/^.*?ERROR:\s*/, '')); },
		event(name, json) { send(name, safe(() => JSON.parse(json), {}) || {}); },
		ctx(json) { ctx = safe(() => JSON.parse(json), ctx) || ctx; },
		// Stats exist at all (the settings show the switch and the notice)
		offered: keys,
		allowed,
		allow(on) {
			window.CGBridge.dataSet('stats_ok', on ? '1' : '0');
			if (on) { start(); return; }
			state = 'off';
			queue = [];
			safe(() => bb && bb.stopTracking());
		},
	};
})();

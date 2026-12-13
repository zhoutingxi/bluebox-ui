/* ============================================================
 *  ui-sound.js  —  界面音效引擎（科幻 / 太空 / 迷幻 / 赛博）
 * ------------------------------------------------------------
 *  设计目标
 *  ----------
 *     不要「卡塔卡塔」的机械点击音，要的是：
 *       · 科幻 —— 未来感、有金属光泽的泛音
 *       · 太空 —— 空旷深邃，有回声与长尾
 *       · 迷幻 —— 频率滑移、轻微失谐，飘忽感
 *       · 赛博 —— 带数字感的方波与高频闪烁
 *       · 余音长、悠扬好听 —— 慢释放 + 混响 + 延迟反馈
 *
 *  合成技法（这是和常见「短促提示音」的根本区别）
 *  ----------
 *   1. 多振荡器失谐叠加
 *      同一个音用 2~3 个振荡器，各自偏移几音分（cent），
 *      形成缓慢的「拍频」—— 这正是迷幻/飘忽感的来源。
 *
 *   2. 长释放包络
 *      普通提示音 release 只有几十毫秒，这里是 0.6~2.5 秒，
 *      让声音自然「飘散」而不是「掐断」。
 *
 *   3. 回声延迟（Delay + 反馈）
 *      带反馈的延迟线会产生多次重复、逐次衰减的回声，
 *      营造太空的空旷感。反馈量控制在 0.3~0.45，避免失控啸叫。
 *
 *   4. 程序化混响（Convolver）
 *      用指数衰减噪声生成脉冲响应（IR）做卷积混响，
 *      不加载任何外部音频文件，却有真实的混响长尾。
 *
 *   5. 频率滑移（Glide）
 *      用 exponentialRampToValueAtTime 让音高滑行，
 *      产生「呜——」的飞行感。
 *
 *   6. 泛音叠加
 *      主音 + 八度 + 五度 的谐波关系叠放，比纯正弦音「悠扬」。
 *
 *  架构
 *  ----------
 *    振荡器组 → 包络 → 混音总线 ─┬→ 干声 → 主输出
 *                                  ├→ 延迟(反馈) → 主输出
 *                                  └→ 卷积混响 → 主输出
 * ============================================================ */

(function (global) {
    'use strict';

    const STORAGE_KEY = 'bb_sound_enabled';
    const VOLUME_KEY = 'bb_sound_volume';

    /* 全局最小间隔：科幻音本身较长，间隔可比普通提示音大一些 */
    const MIN_INTERVAL = 90;
    /* 同音色去重窗口 */
    const THROTTLE_WINDOW = 320;

    let _ctx = null;
    let _master = null;      /* 总音量 */
    let _dry = null;         /* 干声总线 */
    let _delayIn = null;     /* 延迟输入 */
    let _reverbIn = null;    /* 混响输入 */

    let _enabled = (function () {
        try {
            const v = localStorage.getItem(STORAGE_KEY);
            return v === null ? true : v === '1';
        } catch (e) { return true; }
    })();

    let _volume = (function () {
        try {
            const v = localStorage.getItem(VOLUME_KEY);
            if (v === null) return 0.26;
            const n = parseInt(v, 10);
            return isFinite(n) ? Math.max(0, Math.min(1, n / 100)) : 0.26;
        } catch (e) { return 0.26; }
    })();

    let _lastPlayAt = 0;
    const _lastByKind = {};

    /* ============================================================
     *  静音窗口
     * ------------------------------------------------------------
     *  问题：执行一次工作流会连续产生一串提示消息
     *    开始音 → 📤 已注入 → ⏳ 排队中 → ✅ 完成 → ...
     *  如果每条消息都发声，会连成一串「叮叮叮」，很吵。
     *
     *  解法：任务开始时打开一个静音窗口，此期间的消息提示音全部屏蔽，
     *  只有【明确指定的关键音】（如完成音 finish）能穿透。
     *
     *  注意区分「消息音」和「关键音」：
     *    · 消息音（success/error/warn/info）—— 会被静音窗口拦截
     *    · 关键音（start/finish/click/drop 等）—— 直接 play，不受影响
     *  这样执行期间只有首尾两次发声，中间过程安静。
     * ============================================================ */
    let _muteUntil = 0;

    /**
     * 打开静音窗口。
     * @param {number} ms 持续毫秒数
     */
    function muteFor(ms) {
        const until = Date.now() + Math.max(0, Number(ms) || 0);
        if (until > _muteUntil) _muteUntil = until;
    }

    /** 立即结束静音窗口（任务结束时调用，让完成音能立刻响） */
    function unmute() {
        _muteUntil = 0;
    }

    /** 当前是否处于静音窗口内 */
    function isMuted() {
        return Date.now() < _muteUntil;
    }

    /* ============================================================
     *  音频图搭建
     * ============================================================ */

    /**
     * 程序化生成混响脉冲响应。
     *
     * 原理：真实混响 = 声音在空间里反复反射的叠加。
     * 这里用「指数衰减的白噪声」近似 —— 噪声代表密集反射，
     * 指数衰减代表能量随时间耗散。两者相乘就得到自然的混响尾音。
     *
     * @param {number} seconds  混响时长
     * @param {number} decay    衰减指数（越大衰减越快）
     */
    function makeImpulseResponse(seconds, decay) {
        const ctx = _ctx;
        const rate = ctx.sampleRate;
        const len = Math.max(1, Math.floor(rate * seconds));
        const ir = ctx.createBuffer(2, len, rate);

        for (let ch = 0; ch < 2; ch++) {
            const data = ir.getChannelData(ch);
            for (let i = 0; i < len; i++) {
                const t = i / len;
                /* 指数衰减包络 */
                const env = Math.pow(1 - t, decay);
                /* 前 4% 是直达声，不做随机化，让混响听起来「有源头」 */
                const n = (t < 0.04) ? 0.6 : (Math.random() * 2 - 1);
                data[i] = n * env;
            }
        }
        return ir;
    }

    function ensureCtx() {
        if (_ctx) return _ctx;
        try {
            const Ctor = global.AudioContext || global.webkitAudioContext;
            if (!Ctor) return null;
            _ctx = new Ctor();

            _master = _ctx.createGain();
            _master.gain.value = _volume;
            _master.connect(_ctx.destination);

            /* ---- 干声 ---- */
            _dry = _ctx.createGain();
            _dry.gain.value = 0.75;      /* 保留主体清晰度 */
            _dry.connect(_master);

            /* ---- 延迟（太空回声）----
               一条带反馈的延迟线：声音出去 → 延迟 → 衰减后回送自己。
               反馈 0.38 会产生约 3~5 次可闻回声，再多就会糊。 */
            _delayIn = _ctx.createGain();
            _delayIn.gain.value = 1.0;
            const delay = _ctx.createDelay(1.0);
            /* ★ 延迟时间 160ms、反馈 0.30
               ------------------------------------------------------------
               原来 230ms / 0.36 时，回声能听到 3 次以上，
               尾音被拉到 1 秒开外 —— 与「缩短」的意图相反。
               
               160ms 的回声更短促，配合 0.30 的反馈，
               相当于「一声回响 + 一次余音」，约 0.32 秒内收干净。
               听感上仍然是「有余韵」，但不会拖成长长的一串。
               
               注意：这个值是全局的，所有音效共用同一条延迟线。 */
            delay.delayTime.value = 0.16;
            const fb = _ctx.createGain();
            fb.gain.value = 0.30;
            /* 回声加低通：真实空间里高频衰减更快，声音才不会变刺 */
            const damp = _ctx.createBiquadFilter();
            damp.type = 'lowpass';
            damp.frequency.value = 2400;
            const delayOut = _ctx.createGain();
            delayOut.gain.value = 0.34;

            _delayIn.connect(delay);
            delay.connect(damp);
            damp.connect(fb);
            fb.connect(delay);           /* 反馈回路 */
            delay.connect(delayOut);
            delayOut.connect(_master);

            /* ---- 卷积混响（太空纵深）---- */
            _reverbIn = _ctx.createGain();
            _reverbIn.gain.value = 1.0;
            const conv = _ctx.createConvolver();
            try {
                /* ★ 混响 2.6s → 1.4s，衰减指数 2.2 → 3.0
                   ------------------------------------------------------------
                   混响是「长尾」的另一个来源：即使主体音早已结束，
                   Convolver 仍会持续输出 2.6 秒的残响。
                   缩短到 1.4 秒并加大衰减指数，尾音收得更快，
                   同时保留「空间感」—— 只是空间变小，不是没有空间。 */
                conv.buffer = makeImpulseResponse(1.4, 3.0);
            } catch (e) { }
            const reverbOut = _ctx.createGain();
            reverbOut.gain.value = 0.38;

            _reverbIn.connect(conv);
            conv.connect(reverbOut);
            reverbOut.connect(_master);

        } catch (e) {
            _ctx = null;
        }
        return _ctx;
    }

    function unlock() {
        const ctx = ensureCtx();
        if (!ctx) return;
        if (ctx.state === 'suspended') {
            try { ctx.resume(); } catch (e) { }
        }
    }

    function bindAutoUnlock() {
        const handler = function () {
            unlock();
            try {
                document.removeEventListener('pointerdown', handler, true);
                document.removeEventListener('keydown', handler, true);
                document.removeEventListener('touchstart', handler, true);
            } catch (e) { }
        };
        try {
            document.addEventListener('pointerdown', handler, true);
            document.addEventListener('keydown', handler, true);
            document.addEventListener('touchstart', handler, true);
        } catch (e) { }
    }

    /* ============================================================
     *  发声单元
     * ============================================================ */

    /**
     * 发一个音。
     *
     * @param {object} o
     *   freq      起始频率
     *   toFreq    滑移目标频率（可选，产生「呜——」的滑音）
     *   type      波形 sine / triangle / square / sawtooth
     *   attack    起音秒数
     *   hold      持续秒数
     *   release   释放秒数（★ 长释放是「悠扬」的关键）
     *   gain      音量
     *   detune    失谐（音分），用于多振荡器叠出飘忽感
     *   delay     相对当前时间的延迟（用于琶音/音序）
     *   fx        效果发送量 { delay, reverb }，0~1
     */
    function voice(o) {
        const ctx = ensureCtx();
        if (!ctx) return;
        o = o || {};

        const t0 = ctx.currentTime + (o.delay || 0);
        const attack = o.attack !== undefined ? o.attack : 0.015;
        const hold = o.hold !== undefined ? o.hold : 0.05;
        const release = o.release !== undefined ? o.release : 1.2;
        const total = attack + hold + release;

        const osc = ctx.createOscillator();
        osc.type = o.type || 'sine';

        const freq = o.freq || 440;
        osc.frequency.setValueAtTime(freq, t0);
        if (o.detune) {
            try { osc.detune.setValueAtTime(o.detune, t0); } catch (e) { }
        }
        if (o.toFreq && o.toFreq !== freq) {
            try {
                osc.frequency.exponentialRampToValueAtTime(
                    Math.max(20, o.toFreq), t0 + attack + hold + release * 0.6);
            } catch (e) { }
        }

        /* ★ 颤音（Vibrato）
           ------------------------------------------------------------
           在振荡器的 detune 上叠加一个低频正弦波，让音高做规律摆动。
           真实的颤音有三个特征，这里都对齐：
             ① 频率低（4~7Hz）：太快会变成「抖」，太慢听不出摆动
             ② 幅度小（几音分到十几音分）：十几音分以上就变成了走音
             ③ 渐入（delay）：起音瞬间不颤，过一会儿才慢慢开始 ——
                真乐器的颤音都是这样，一开始就抖会显得机械

           参数：
             o.vibrato      幅度（音分），如 12 表示 ±12 音分
             o.vibratoRate  速率（Hz），默认 5
             o.vibratoDelay 渐入时间（秒），默认 0.25
             用独立 LFO 振荡器调制 detune 的 AudioParam，
             这是 Web Audio 的标准做法，CPU 开销可以忽略。 */
        if (o.vibrato && o.vibrato > 0) {
            try {
                const lfo = ctx.createOscillator();
                lfo.type = 'sine';
                lfo.frequency.value = (o.vibratoRate === undefined ? 5 : o.vibratoRate);

                /* 深度增益：从 0 渐升到目标幅度，
                   实现「起音不颤、稍后才颤」的自然效果 */
                const depth = ctx.createGain();
                const vDelay = (o.vibratoDelay === undefined ? 0.25 : o.vibratoDelay);
                const vFull = vDelay + 0.4;    /* 用 0.4 秒爬满 */
                /* ★ 起点必须是 0，不能用极小值
                   ------------------------------------------------------------
                   connect 到 AudioParam 是【叠加】关系，
                   如果起点用 0.0001 之类的极小值无所谓；
                   但如果误设成接近满幅，就会让整个音高偏移。
                   这里用 0：颤音前完全不调，渐入后再摆到 ±vibrato 音分。 */
                depth.gain.setValueAtTime(0, t0);
                depth.gain.setValueAtTime(0, t0 + vDelay);
                depth.gain.linearRampToValueAtTime(o.vibrato, t0 + vFull);

                lfo.connect(depth);
                depth.connect(osc.detune);     /* 叠加到已有 detune 上，不覆盖 */
                lfo.start(t0);
                try { lfo.stop(t0 + total + 0.05); } catch (e) { }
            } catch (e) { }
        }

        /* 包络
           ------------------------------------------------------------
           两种模式：
             ① 普通（默认）：快速起音 → 保持 → 长释放
                适合「叮」「嗒」这类瞬时提示音。
             ② 渐强（o.crescendo）：从极轻开始，一路抬高到峰值，
                再回落到零。适合「由小到大」的推近/展开感 ——
                靠音量爬升营造「越来越近」，而不是靠音高滑动。

           渐强模式必须用线性斜坡：指数斜坡在接近 0 时变化极其缓慢，
           听感上「前面一大段都听不见」，反而像延迟发声。
           普通模式仍用指数，衰减更自然。 */
        const g = ctx.createGain();
        const peak = (o.gain === undefined ? 0.5 : o.gain);

        if (o.crescendo) {
            const rise = (o.rise === undefined ? 0.35 : o.rise);

            if (o.head > 0) {
                /* ★ 带音头：先给一个短促的「起音」，再进入渐强
                   ------------------------------------------------------------
                   纯渐强的通病是「开头太虚」——声音从几乎无声爬上来，
                   听感上像慢慢浮现，缺少「这一刻发生了什么事」的提示。

                   音头 = 在 t0 处快速冲到一个小峰值（headLevel），
                   然后在 head 时间内回落到近零，
                   之后才接入正常的渐强爬升。
                   这样既有「砰」的一下起势，又保留由小到大的推近感。

                   实现要点：
                     · 音头用 linearRamp 快速上冲（0.008s），够干脆
                     · 回落到 0.02 而不是 0，避免 Web Audio 对 0 增益的静音，
                       同时保留极轻的底噪，让渐强衔接自然 */
                const hHead = o.head;                       /* 音头时长 */
                const hLv = (o.headLevel === undefined ? 0.45 : o.headLevel) * peak;
                g.gain.setValueAtTime(0.0005, t0);
                g.gain.linearRampToValueAtTime(Math.max(0.0002, hLv), t0 + 0.008);
                g.gain.linearRampToValueAtTime(0.02 * peak, t0 + hHead);
                /* 从音头残余处接上渐强 */
                g.gain.linearRampToValueAtTime(Math.max(0.0002, peak), t0 + hHead + rise);
                g.gain.linearRampToValueAtTime(0.0001, t0 + total);
            } else {
                /* 起点不能是 0（Web Audio 对 0 做增益会静音），取极小值 */
                g.gain.setValueAtTime(0.0005, t0);
                g.gain.linearRampToValueAtTime(Math.max(0.0002, peak), t0 + rise);
                g.gain.linearRampToValueAtTime(0.0001, t0 + total);
            }
        } else {
            g.gain.setValueAtTime(0.0001, t0);
            g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t0 + attack);
            g.gain.setValueAtTime(Math.max(0.0002, peak), t0 + attack + hold);
            g.gain.exponentialRampToValueAtTime(0.0001, t0 + total);
        }

        osc.connect(g);

        /* 效果发送 */
        const fx = o.fx || {};
        const sendDry = (fx.dry === undefined ? 1 : fx.dry);
        const sendDelay = (fx.delay === undefined ? 0.35 : fx.delay);
        const sendReverb = (fx.reverb === undefined ? 0.55 : fx.reverb);

        if (sendDry > 0) {
            const gd = ctx.createGain();
            gd.gain.value = sendDry;
            g.connect(gd);
            gd.connect(_dry);
        }
        if (sendDelay > 0 && _delayIn) {
            const gdl = ctx.createGain();
            gdl.gain.value = sendDelay;
            g.connect(gdl);
            gdl.connect(_delayIn);
        }
        if (sendReverb > 0 && _reverbIn) {
            const grv = ctx.createGain();
            grv.gain.value = sendReverb;
            g.connect(grv);
            grv.connect(_reverbIn);
        }

        osc.start(t0);
        osc.stop(t0 + total + 0.05);
    }

    /* ============================================================
     *  噪声发声单元
     * ------------------------------------------------------------
     *  为什么需要它
     *  ------------------------------------------------------------------
     *  voice() 只会产生【乐音】—— 有明确音高、能听出「哆来咪」。
     *  但很多真实动作的声音不是乐音，而是噪声：
     *
     *    「嚓」= 纸张摩擦、布料摩擦  → 宽频噪声 + 快速衰减
     *    「啪」= 硬物碰撞、击掌      → 极短宽频噪声 + 少量低频冲击
     *
     *  乐音听起来像「电子提示音」，噪声才像「东西真的动了」。
     *  这就是为什么滑音会显得诙谐 —— 滑音是音乐化处理，
     *  而文件落地、节点放下都是物理动作，需要物理质感。
     *
     *  @param {object} o
     *    dur      总时长（秒）
     *    gain     音量
     *    filter   滤波类型 'lowpass' | 'highpass' | 'bandpass'
     *    freq     滤波截止/中心频率
     *    q        滤波 Q 值（bandpass 时决定带宽）
     *    attack   起音（秒），默认极短
     *    decayPow 衰减曲线指数，越大衰减越快（越「干」）
     *    delay    相对延迟
     *    fx       效果发送 { dry, delay, reverb }
     * ============================================================ */
    function noise(o) {
        const ctx = ensureCtx();
        if (!ctx) return;
        o = o || {};

        const t0 = ctx.currentTime + (o.delay || 0);
        const dur = (o.dur === undefined ? 0.12 : o.dur);
        const peak = (o.gain === undefined ? 0.3 : o.gain);
        const attack = (o.attack === undefined ? 0.001 : o.attack);
        const decayPow = (o.decayPow === undefined ? 3 : o.decayPow);

        /* 生成一段白噪声缓冲。
           长度按 dur 算，但至少 1 个采样，避免极端参数报错。
           噪声本身不衰减 —— 衰减交给下面的包络做。 */
        const sr = ctx.sampleRate;
        const len = Math.max(1, Math.floor(sr * (dur + 0.02)));
        const buf = ctx.createBuffer(1, len, sr);
        const data = buf.getChannelData(0);
        for (let i = 0; i < len; i++) {
            data[i] = Math.random() * 2 - 1;
        }

        const src = ctx.createBufferSource();
        src.buffer = buf;

        /* 滤波：噪声的「质感」几乎完全由这里决定
             lowpass  → 沉闷、厚实（像布）
             highpass → 尖锐、清脆（像纸/塑料）
             bandpass → 有「嘶」的中频感（像摩擦）

           ★ 为什么要支持两级串联
             真实的纸张摩擦不是单一频段：它同时有
               · 低频的「呼呼」体感（纸面整体滑动）
               · 高频的「簌簌」细节（纤维颤动）
             只用一级滤波，要么闷、要么刺，都像电子音。
             串联与一个 lowpass 就能切出一个可信的宽频「带」。 */
        let node = src;
        if (o.filter) {
            const f = ctx.createBiquadFilter();
            f.type = o.filter;
            f.frequency.value = (o.freq === undefined ? 2000 : o.freq);
            if (o.q !== undefined) f.Q.value = o.q;

            /* ★ 滤波器扫频（freqSweepTo）
               ------------------------------------------------------------
               让截止频率在声音持续期间从 freq 滑到 freqSweepTo。
               效果是「音色逐渐变闷/变亮」，但【没有音高】——
               所以听感上仍然是一个声音在变化，
               不会像真的音高滑落那样产生第二个音。

               这条是「删除声要下沉但不能出现两声」的关键手段：
                 音高滑落 → 两个音（噗、咚）
                 滤波扫频 → 一个音在变（噗↘） */
            if (o.freqSweepTo && o.freqSweepTo !== o.freq) {
                try {
                    f.frequency.setValueAtTime(
                        Math.max(20, o.freq === undefined ? 2000 : o.freq), t0);
                    f.frequency.exponentialRampToValueAtTime(
                        Math.max(20, o.freqSweepTo), t0 + dur * 0.85);
                } catch (e) { }
            }

            src.connect(f);
            node = f;
        }
        if (o.filter2) {
            const f2 = ctx.createBiquadFilter();
            f2.type = o.filter2;
            f2.frequency.value = (o.freq2 === undefined ? 2000 : o.freq2);
            if (o.q2 !== undefined) f2.Q.value = o.q2;
            node.connect(f2);
            node = f2;
        }

        const g = ctx.createGain();

        /* 包络有两种形态，用「是撞击还是滑动」来区分 */

        if (o.swell) {
            /* ★ 渐强型（swell）：用于摩擦、滑动这类「持续动作」
               ------------------------------------------------------------
               翻书页、拖动纸张不是「一击即停」，而是：
                 起 → 纸张开始移动，摩擦声由小变大 → 滑到底 → 渐收

               所以包络是：慢起音 → 峰值 → 中等速度回落。
               与撞击型的「瞬间到顶再急速衰减」完全不同 ——
               这正是「嚓」（撞击）和「哗」（翻页）的区别所在。

               起音时间由 o.attack 控制，通常 30~60ms。
               衰减用指数，但比撞击型平缓（不然又变成「嚓」了）。 */
            const swellPeakT = t0 + Math.max(0.005, attack);
            g.gain.setValueAtTime(0.0001, t0);
            /* 渐强：线性上升更接近「纸被逐渐带动」的感觉，
               指数上升在开头几乎无声，听起来像延迟发声。 */
            g.gain.linearRampToValueAtTime(Math.max(0.0002, peak), swellPeakT);
            /* 回落：先慢后快，符合滑动结束时的自然收声 */
            g.gain.exponentialRampToValueAtTime(
                Math.max(0.0002, peak * 0.45),
                t0 + dur * 0.62);
            g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
        } else {
            /* 撞击型（默认）：极快起音 + 急速衰减
               噪声类音效的「干脆感」全靠这个 ——
               起音哪怕慢 10ms，听起来就会变成「呼」而不是「啪」。 */
            g.gain.setValueAtTime(0.0001, t0);
            g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t0 + attack);

            /* 分段衰减：用几个点近似指数曲线，
               比单条 exponentialRamp 更能控制「前段拖不拖」。
               第 1 个点落在 12% 处降到峰值 12%，
               这一步决定了听到的是「啪」还是「轰」。 */
            const midT = t0 + attack + dur * 0.12;
            g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak * 0.12), midT);
            g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
        }

        node.connect(g);

        /* 效果发送（与 voice 一致的分发规则） */
        const fx = o.fx || {};
        const sendDry = (fx.dry === undefined ? 1 : fx.dry);
        const sendDelay = (fx.delay === undefined ? 0.1 : fx.delay);
        const sendReverb = (fx.reverb === undefined ? 0.2 : fx.reverb);

        if (sendDry > 0) {
            const gd = ctx.createGain();
            gd.gain.value = sendDry;
            g.connect(gd);
            gd.connect(_dry);
        }
        if (sendDelay > 0 && _delayIn) {
            const gdl = ctx.createGain();
            gdl.gain.value = sendDelay;
            g.connect(gdl);
            gdl.connect(_delayIn);
        }
        if (sendReverb > 0 && _reverbIn) {
            const grv = ctx.createGain();
            grv.gain.value = sendReverb;
            g.connect(grv);
            grv.connect(_reverbIn);
        }

        src.start(t0);
        try { src.stop(t0 + dur + 0.05); } catch (e) { }
    }

    /**
     * 失谐和弦：同音高叠放多个微偏移的振荡器。
     *
     * 这是「迷幻」的核心：几音分的偏移会让两个声波缓慢地
     * 同相/反相，产生起伏的「拍频」。
     *
     * @param {number} freq
     * @param {object} o  传给 voice 的参数
     * @param {Array} cents 各振荡器的失谐量（音分）
     */
    function detuned(freq, o, cents) {
        const arr = cents || [-7, 0, 7];
        for (let i = 0; i < arr.length; i++) {
            const opt = Object.assign({}, o);
            opt.detune = arr[i];
            /* 多个振荡器叠加会变响，按数量分摊 */
            opt.gain = (o.gain === undefined ? 0.4 : o.gain) / Math.sqrt(arr.length);
            voice(opt);
        }
    }

    /* ============================================================
     *  音色库
     * ------------------------------------------------------------
     *  全部遵循：长释放 + 效果发送 + 泛音层次
     * ============================================================ */

    const PRESETS = {

        /* ---------- 消息提示 ---------- */

        /* 成功：上行大三度 + 八度泛音，带余韵
           880 → 1108 是小三度，听感「柔和上行」而非「尖锐」 */
        success: function () {
            voice({ freq: 784, release: 1.6, gain: 0.30, type: 'sine',
                    fx: { dry: 0.7, delay: 0.3, reverb: 0.8 } });
            voice({ freq: 1175, release: 2.0, gain: 0.22, type: 'sine',
                    delay: 0.10, fx: { dry: 0.6, delay: 0.35, reverb: 0.9 } });
            /* 高八度泛音，增加「晶莹」感 */
            voice({ freq: 1568, release: 1.8, gain: 0.10, type: 'sine',
                    delay: 0.16, fx: { dry: 0.4, delay: 0.4, reverb: 1.0 } });
        },

        /* 失败：低频下滑 + 轻微失谐，低沉但不刺耳
           不用方波（太刺），改用三角波 + 长混响，听感是「沉下去」。
           两层叠加时峰值会到 0.88（三路效果同时出声），
           这里压低各自的 gain，留出余量避免削波。 */
        error: function () {
            voice({ freq: 196, toFreq: 130, type: 'triangle',
                    release: 2.2, gain: 0.30,
                    fx: { dry: 0.7, delay: 0.22, reverb: 0.65 } });
            detuned(98, {
                type: 'sine', release: 2.6, gain: 0.22,
                fx: { dry: 0.45, delay: 0.18, reverb: 0.8 }
            }, [-9, 9]);
        },

        /* 警告：单一中频，带轻微颤音感（靠两个微失谐振荡器实现） */
        warn: function () {
            detuned(523, {
                type: 'triangle', release: 1.4, gain: 0.32,
                fx: { dry: 0.75, delay: 0.3, reverb: 0.7 }
            }, [-4, 4]);
        },

        /* 信息：极轻的一缕，几乎只是「有动静」 */
        info: function () {
            voice({ freq: 880, release: 0.9, gain: 0.10, type: 'sine',
                    fx: { dry: 0.5, delay: 0.15, reverb: 0.9 } });
        },

        /* ---------- 交互 ---------- */

        /* 点击：不再用「嗒」，改成极短的高频「星尘」——
           高频 + 长混响 = 像触碰了什么发光的东西 */
        click: function () {
            voice({ freq: 1760, release: 0.45, gain: 0.16, type: 'sine',
                    attack: 0.004,
                    fx: { dry: 0.5, delay: 0.25, reverb: 1.0 } });
        },

        /* 开关开：上行滑音，像系统「展开」 */
        toggleOn: function () {
            voice({ freq: 392, toFreq: 784, type: 'sine',
                    attack: 0.02, hold: 0.06, release: 0.9, gain: 0.28,
                    fx: { dry: 0.7, delay: 0.35, reverb: 0.8 } });
        },

        /* 开关关：下行滑音 */
        toggleOff: function () {
            voice({ freq: 784, toFreq: 392, type: 'sine',
                    attack: 0.02, hold: 0.06, release: 0.9, gain: 0.28,
                    fx: { dry: 0.7, delay: 0.35, reverb: 0.8 } });
        },

        /* 兼容旧调用：不区分开关时默认用开 */
        toggle: function () {
            PRESETS.toggleOn();
        },

        /* 弹层打开：上升扫频 + 混响尾音，像舱门开启 */
        open: function () {
            voice({ freq: 523, toFreq: 1046, type: 'sine',
                    attack: 0.03, hold: 0.10, release: 1.3, gain: 0.26,
                    fx: { dry: 0.6, delay: 0.4, reverb: 1.0 } });
            voice({ freq: 784, toFreq: 1568, type: 'sine',
                    attack: 0.04, hold: 0.08, release: 1.5, gain: 0.14,
                    delay: 0.06,
                    fx: { dry: 0.3, delay: 0.45, reverb: 1.0 } });
        },

        /* 弹层关闭：下降扫频 */
        close: function () {
            voice({ freq: 1046, toFreq: 523, type: 'sine',
                    attack: 0.02, hold: 0.08, release: 1.1, gain: 0.24,
                    fx: { dry: 0.6, delay: 0.35, reverb: 0.9 } });
        },

        /* ---------- 任务流程 ---------- */

        /* 任务开始：三音琶音上行（这组音程是大调五声，听感开阔） */
        /* 任务开始：三音琶音上行（大调五声，听感开阔）
           ★ 时长控制：最长约 1.08 秒
             原 release 1.6 + 铺底 2.0，实际尾音到 2.08 秒，
             连续执行时上一次的声音还没散尽下一次就开始，显得拖沓。
             这里把 release 压到 0.85、铺底 1.0，
             起音间隔也收窄（0.11 → 0.09），整体更紧凑。 */
        /* 任务开始：单音 + 回荡尾音
           ★ 为什么改成单音
             三个音叠在一起虽然「开阔」，但听感偏散、偏长。
             改成单音后，回荡感全部交给效果链的反馈延迟来做：
               每 230ms 一次回声，幅度按 0.36 递减
               第 1 次 0.23s / 第 2 次 0.46s / 第 3 次 0.69s（已很弱）
             所以主体只要 0.4 秒，加上回声整体约 0.7 秒就收干净，
             比三音方案更利落，余韵也更集中。

           音高选 659Hz（E5）：比 C5 更有「启动」的明亮感，
           又不至于像高八度那样尖锐。 */
        start: function () {
            voice({ freq: 659, release: 0.35, gain: 0.30, type: 'sine',
                    attack: 0.012, hold: 0.04,
                    /* ★ 回声量要克制
                       delay send 太高（如 0.75）时，回声能听到 3 次以上，
                       总可闻时长被拉到 1.2 秒以上 —— 与「缩短」的意图相反。
                       这里降到 0.45，第 2 次回声已很弱，整体约 0.7 秒收尾。
                       回荡感来自「有没有回声」，不是「回声有多久」。 */
                    fx: { dry: 0.65, delay: 0.45, reverb: 0.45 } });
        },

        /* 任务完成：大三和弦 + 高八度泛音，最华丽的一个
           这是「完成感」最强的时刻，可以多给一点 */
        /* 任务完成：大三和弦 + 泛音，最华丽的一个
           ★ 时长控制：最长约 1.49 秒
             原 release 2.6~2.8 + 泛音延迟 0.3，实际尾音到 3.17 秒，
             比体感更长，且容易和下一次操作的声音叠在一起。
             这里把 release 整体压到 1.0~1.2、起音间隔收窄到 60ms，
             保留和弦层次（琶音错开仍是必要的，避免四音齐响削波），
             但整体收进 1.5 秒内。 */
        /* 任务完成：单音 + 回荡尾音（比 start 更长更满一点）
           ★ 设计
             同样走单音 + 反馈延迟的路子，但：
               · 音高用 880Hz（A5），比 start 的 659 更高更「亮」
               · 主体 release 0.7s，回声延续到约 1.0s
               · 混响发送略高，让它比 start 更有「完成感」的分量

             用 880 而不是再叠一个八度泛音：
             单个音已经够清晰，叠泛音会让「收干净」变难，
             完成音只需要比开始音更亮、更长一点即可。 */
        finish: function () {
            voice({ freq: 880, release: 0.55, gain: 0.36, type: 'sine',
                    attack: 0.015, hold: 0.05,
                    /* 与 start 同一套克制策略：
                       delay 0.5 只留 1~2 次可辨回声，整体约 0.95 秒收尾，
                       比 start 略长一点（完成需要更有分量），但不再拖到 1.5 秒。 */
                    fx: { dry: 0.62, delay: 0.5, reverb: 0.6 } });
        },

        /* 工作流切换：短暂、干脆、有「切换到位」的确定感
           ------------------------------------------------------------
           不和现有任何音效复用，特意选了差异明显的组合：
             · 基频 587Hz（D5），介于 start 的 659 与 finish 的 880 之间
             · 加一个小三度泛音 698Hz（F5），形成轻微的「棱角」——
               纯单音太柔，加上这个小三度会有「咔哒锁定」的利落感
             · 两颗音错开 25ms 极短起音，听感像一次快速的「嘀嗒」
             · 释放只有 0.22 秒，几乎不带尾音：切换要的是干脆，不是余韵

           回声只给一点点（0.2），保证在静音窗口之外也不会拖长。 */
        workflow: function () {
            voice({ freq: 587, release: 0.22, gain: 0.26, type: 'sine',
                    attack: 0.004, hold: 0.02,
                    fx: { dry: 0.85, delay: 0.2, reverb: 0.15 } });
            voice({ freq: 698, release: 0.18, gain: 0.13, type: 'triangle',
                    attack: 0.004, hold: 0.015, delay: 0.025,
                    fx: { dry: 0.8, delay: 0.15, reverb: 0.12 } });
        },

        /* 大图弹窗：像镜头「拉近对焦」的一声
           ------------------------------------------------------------
           设计思路：大图弹窗的本质是「把画面放大来看」，
           所以用【上行滑音】模拟对焦/推近的过程。

           频率 440 → 880（整整一个八度），滑行 0.18 秒，
           听感是「嗡——」地一下推上去，而不是「叮」的一下。
           比 workflow 更绵长、比 start 更轻，位置介于两者之间。

           释放 0.5 秒配合中等混响，让它有「画面铺满屏幕」的纵深，
           但不会像 finish 那样华丽 —— 弹窗是常用操作，不能太重。 */
        /* 大图弹窗：由小到大的单音
           ------------------------------------------------------------
           之前用 440→880 的上行滑音，滑音在界面音里会显得「滑稽」
           （像卡通效果），不符合大图查看这种正式操作的气质。

           改成【音高固定、音量渐强】：
             · 单音 587Hz（D5），全程不变调
             · 从几乎无声开始，0.55 秒内线性抬高到峰值
             · 再 0.6 秒回落
           听感是「嗡————」由远及近地浮上来，
           比滑音稳重，也比单纯的「叮」更有「展开一幅画」的分量。

           总时长约 1.15 秒，比原来的 0.66 秒稍长，符合「时间可以稍长」。 */
        zoomIn: function () {
            /* ★ 清脆的「叮」长音
               ------------------------------------------------------------
               放弃了钢琴合成（合成法做不出真钢琴，反而越来越像电子琴），
               回到最简单也最可靠的方案：一个高频正弦音 + 少量泛音。

               要「叮」而不是「嗡」，关键在这三点：
                 ① 音高必须高（1568Hz = G6）：
                    400~700Hz 是「嗡」的频段，一进这个区间就发闷。
                    1568Hz 已经接近铃音/三角铁的明亮区。
                 ② 起音必须极快（3ms）：
                    慢起音会「渐入」，听感就是「嗡」。
                    3ms 的瞬起才有「敲击」的清脆感。
                 ③ 混响必须少（0.25）：
                    混响一多，声音尾巴会混成一片糊状的低频余响 ——
                    这正是「嗡」的来源。只给一点点空间感即可。

               加一个 3136Hz（高八度）的极轻泛音：
               为什么要有它 —— 纯 1568Hz 单音会显得单薄像测试音，
               叠一个高八度泛音后有「金属光泽」，才是「叮」。

               ★ 本轮调整
                 音量 0.18 → 0.11（再降 39%，更含蓄）
                 时长 1.35 → 2.6 秒（明显延长，留出回味空间）
                 颤音 ±9 音分 / 5.2Hz（极轻微，几乎感觉不到「抖」，
                        只是让长尾不再像死板的电子音）

               ★ 为什么要颤音
                 纯正弦波拖长到 2 秒以上，尾巴会显得又平又假 ——
                 这正是「嗡」的感受来源之一。
                 加一点极轻的颤音后，音高有了细微起伏，
                 听感立刻从「电子音」变成「有生命的声音」。
                 9 音分的幅度约等于人耳可辨下限的 1.5 倍，
                 属于「能感觉到活，但说不出哪里在动」的程度。 */
            voice({ freq: 1568, type: 'sine',
                    attack: 0.003, hold: 0.02, release: 2.55,
                    /* ★ 音量再降：0.11 → 0.055 → 0.028
                       大图弹窗是最高频的操作（每看一次图就触发一次），
                       响度应该压到「几乎只是背景」的层次。
                       0.028 大约是 finish（0.36）的 8%，
                       安静环境下能听清，环境稍有噪音就会融进背景，
                       不会在反复看图时形成干扰。 */
                    gain: 0.028,
                    /* ★ 颤音更含蓄：9 → 3.5 音分
                       9 音分时摆动幅度接近 1%，人耳能明确分辨出「在抖」。
                       降到 3.5 音分（约 0.2%）后，低于「明显颤音」的门槛，
                       只在长尾里留下一点点不易察觉的起伏 ——
                       听感是「这个音是活的」，而不是「这个音在颤」。

                       速率反而从 5.2 提到 6.4Hz：
                       更快的微摆比慢摆更不容易被识别为「颤音」，
                       而是融进音色里，像一种自然的「光泽」。

                       渐入时间 0.30 → 0.55 秒：
                       前面大半段时间完全不颤，只在尾巴后半段才出现，
                       存在感进一步降低。 */
                    vibrato: 3.5,
                    vibratoRate: 6.4,
                    vibratoDelay: 0.55,
                    fx: { dry: 0.9, delay: 0.10, reverb: 0.25 } });

            /* 高八度泛音：只在开头最响，快速衰减，
               提供「金属光泽」而不干扰主音。
               音量同步下调，颤音参数与主音保持一致，
               让两个音始终「绑在一起」，不会一个抖一个不抖。 */
            voice({ freq: 3136, type: 'sine',
                    attack: 0.002, hold: 0.01, release: 0.75,
                    /* 泛音同步减半，保持与主音的比例不变（约主音的 30%） */
                    gain: 0.008,
                    vibrato: 3.5,
                    vibratoRate: 6.4,
                    vibratoDelay: 0.55,
                    fx: { dry: 0.85, delay: 0.05, reverb: 0.15 } });
        },

        /* 对比图弹窗：左右两半「分合」的双音
           ------------------------------------------------------------
           对比弹窗的语义是「A 与 B 并排」，
           所以用【两个音错开极短时间】暗示左右并列：
             低音 392（G4）→ 表左
             高音 587（D5）→ 表右
           间隔 55ms 快速涌现，形成「刷——开」的展开感。

           两者相差纯五度，听感协调（不像三度那样有倾向性），
           契合「对比」需要的中性立场。 */
        compare: function () {
            voice({ freq: 392, release: 0.42, gain: 0.22, type: 'sine',
                    attack: 0.008, hold: 0.03,
                    fx: { dry: 0.72, delay: 0.25, reverb: 0.45 } });
            voice({ freq: 587, release: 0.48, gain: 0.20, type: 'sine',
                    attack: 0.008, hold: 0.03, delay: 0.055,
                    fx: { dry: 0.72, delay: 0.25, reverb: 0.45 } });
        },

        /* 图库点选：极轻、极短的一下「拈」
           ------------------------------------------------------------
           图库缩略图单击是最高频的操作（浏览时一张张点过去），
           声音必须满足三个条件：
             · 极短（0.12s）—— 连续点击不能糊成一片
             · 极轻（0.10）—— 高频操作不该有声压
             · 音高偏高（2093Hz = C7）—— 轻快不沉闷

           用两个几乎同时的音（相差 40ms）营造「双触点」的错觉，
           像手指点了两下 —— 比单音更有「选中」的实感，
           又因为极短，不会拖尾。

           这个音效独立于 click：click 是「按到按钮」，
           这个是「选中了一张图」，语义不同应当听觉不同。 */
        select: function () {
            /* ★ 翻书页声
               ------------------------------------------------------------
               从双音（2093 + 2637）改成纸张摩擦的【噪声】。

               为什么这个动作用噪声更贴切：
                 点图库缩略图是「在一叠图里翻到某一张」——
                 它天然对应翻页这个物理动作。
                 而乐音（哪怕两个音）听起来始终是「电子提示」，
                 噪声才有「东西真的被翻开」的质感。

               三层叠加，模拟真实翻页：

                 ① 主体摩擦：宽带噪声
                    1000Hz 低通 串 700Hz 高通 → 只留中间一段
                    这样既有中频的「实」又不至于闷。
                    用 swell 渐强包络：声音由小变大再收，
                    这是「持续滑动」而不是「一击」。

                 ② 纸张纤维的高频细节
                    4200Hz 高通，音量较小、更短
                    负责那一点「簌」的锐度 ——
                    只有低频的噪声听起来像布，加上高频才像纸。

                 ③ 起手的轻触
                    极短的低频噪声，模拟手指按住纸边
                    没有它，声音会显得凭空出现。

               ★ 时长：0.22s → 0.13s
                 第一版为了体现「翻页是个过程」给到了 0.22 秒，
                 连续点缩略图时会觉得声音还没散尽下一次就来了。

                 压缩时不是等比缩 —— 那样会失去「渐强」的特征：
                   · 起音 0.045 → 0.026：仍然保留由小到大的过程，
                     但它是「快速翻过」而不是「慢慢掀起」
                   · 主体 0.22 → 0.13：整体缩短约 40%
                   · 高频层 0.16 → 0.10：跟着主体一起收，
                     避免主体结束了高频还在拖一条尾巴

                 峰值时刻大约在 0.026s，之后一路回落到 0.13s 结束，
                 听感是干脆的一下「哗」，而不是一段「沙——」。 */
            /* ① 主体摩擦：宽带 + 渐强包络
               dur 0.13 → 0.10，起音 0.026 → 0.020。
               起音不能再压了：低于 15ms 就听不出「渐强」，
               会退化成撞击型的「嚓」。0.020 是保留翻页感的下限。 */
            /* 定版：dur 0.06s / gain 0.18 / attack 0.022s
               ------------------------------------------------------------
               注意起音占了全程的 1/3（0.022 / 0.06）：
               渐强段被拉长、回落段被压短，整体听感更接近
               「快速掀一下」而不是「完整翻一页」——
               这是这一版与之前最大的手感差别，属于刻意取舍。 */
            noise({ dur: 0.06, gain: 0.18, attack: 0.022,
                    swell: true,
                    filter: 'lowpass', freq: 3400,
                    filter2: 'highpass', freq2: 700, q2: 0.7,
                    fx: { dry: 0.95, delay: 0.03, reverb: 0.08 } });

            /* ② 高频纤维细节：跟着一起缩，且要在主体结束前收干净 */
            noise({ dur: 0.045, gain: 0.065, attack: 0.015, delay: 0.003,
                    swell: true,
                    filter: 'highpass', freq: 4200,
                    fx: { dry: 0.9, delay: 0.02, reverb: 0.06 } });

            /* ③ 起手轻触：极短 */
            noise({ dur: 0.018, gain: 0.065, attack: 0.001,
                    filter: 'lowpass', freq: 900,
                    fx: { dry: 0.95, delay: 0, reverb: 0.04 } });
        },

        /* 链路图节点点选：单音
           ------------------------------------------------------------
           select 是双音（2093 + 2637，后者延后 40ms），
           那个「拈-拈」的双触点适合「从图库里挑一张图」——
           它暗示逐个点选时的一点节奏感。

           但链路图里点节点是另一回事：
             · 节点通常是「先点开看参数，再点另一个比较」
             · 动作更离散，不需要那一层节奏
             · 而且画布上视觉反馈已经很明确（边框高亮、参数面板刷新），
               再给两下音反而显得啰嗦

           所以节点点选改为单音：同一频段（2093Hz，保持「点选」的
           音区一致），但只用一击，时长稍长一点让它站得住。

           为什么还是 2093Hz：
             保持「点选」这个语义的音区统一 —— 用户听到这个高度
             就知道「选中了某个东西」，只是这次是一下而不是两下。 */
        nodeSelect: function () {
            voice({ freq: 2093, type: 'sine',
                    attack: 0.002, hold: 0.012, release: 0.20,
                    gain: 0.36,
                    /* ★ 只给单音，但音量不能减半 ——
                       双音时两个音叠加会更响，单音要单独撑住响度。
                       0.36 略低于 select 主音的 0.38，
                       因为少了第二个音的叠加，实际听感已经相当。 */
                    fx: { dry: 0.95, delay: 0.05, reverb: 0.12 } });
        },

        /* 图库导入落图：「嚓」
           ------------------------------------------------------------
           原来用 330→196Hz 的下滑音，听起来像卡通音效，
           和「文件放进图库」这件事实在没有关系。

           改成物理声音：一叠纸/一张照片被放下时的摩擦声。
           构成是【带通噪声】而不是振荡器 —— 没有音高，所以不会被
           听成旋律；带通落在 3.2kHz 附近，是纸张摩擦最集中的频段。

           两层叠加：
             第 1 层 短促高频 → 那一下「擦」
             第 2 层 稍低稍长 → 落定后的余感（不是回声，是材质残余）

           时长也很关键：0.10 秒。再长就变成「嘶——」，
           再短就只剩一个「嗒」听不出是纸。
           延迟和混响都压得很低：落图是干爽的动作，不需要空间感。 */
        drop: function () {
            /* 「擦」的主体：高频带通噪声，极短 */
            noise({ dur: 0.10, gain: 0.34, attack: 0.001,
                    filter: 'bandpass', freq: 3200, q: 1.1,
                    fx: { dry: 0.95, delay: 0.04, reverb: 0.10 } });
            /* 材质残余：稍低、稍长，给一点「厚度」 */
            noise({ dur: 0.075, gain: 0.16, attack: 0.002, delay: 0.012,
                    filter: 'bandpass', freq: 1500, q: 1.6,
                    fx: { dry: 0.85, delay: 0.03, reverb: 0.08 } });
        },

        /* 链路图节点落地：「啪」
           ------------------------------------------------------------
           与 drop 的区别（很重要，两者要能听出来）：
             drop  = 软的东西放下 → 噪声偏宽、偏长、有摩擦感「嚓」
             nodeLand = 硬的方块落下 → 噪声极短、偏高频、干脆「啪」

           构成：
             ① 极短高频噪声（4.5kHz）→ 撞击的「啪」
                时长只有 0.035 秒，比 drop 短一半以上
             ② 一点低频冲击（120Hz 正弦，带下滑）→ 是「方块有重量」
                没有这一层，纯噪声只有「啪」没有「落地」感

           两者结合才像「一个方块被放到画布上」。 */
        nodeLand: function () {
            /* ★ 提亮版「啪」
               ------------------------------------------------------------
               上一版听起来发闷，原因有三：

               ① 高频噪声衰减太快（4.5ms 就掉到 12%）
                  高频需要一点时间才能被耳朵感知，衰减过急会显得「薄」
                  而不是「脆」。这里把时长放宽到 0.055s。

               ② 高通 4500Hz 偏低
                  人耳在 2~5kHz 最敏感，能量堆在这里会觉得「响但不亮」。
                  提到 6000Hz 后，主体落在更靠上的位置，
                  听感从「啪（闷）」变成「啪！（清脆）」。
                  同时用 Q 稍微抬起截止点，让高频更突出。

               ③ 低频冲击太重太长
                  原来 150Hz 正弦持续 0.081s，比撞击声本身长一倍多 ——
                  撞完了低频还在响，就是「闷」的直接来源。
                  现在增益降到 0.11、时长压到 0.045s，
                  只保留一点点「有重量」的暗示，不再主导听感。

               另外加了一层极短的高频「尖」：
                 8kHz 的 12ms 噪声，几乎只是一声啮音，
                 作用是给「啪」加一个清晰的起音边缘，
                 这是让声音显得「锐利」的关键。 */
            /* ① 主撞击：高频宽带噪声，略放宽时长 */
            noise({ dur: 0.055, gain: 0.34, attack: 0.0006,
                    filter: 'highpass', freq: 6000, q: 0.9,
                    fx: { dry: 1.0, delay: 0.02, reverb: 0.05 } });

            /* ② 起音尖：极短极高频，负责「锐」 */
            noise({ dur: 0.012, gain: 0.22, attack: 0.0003,
                    filter: 'highpass', freq: 8000,
                    fx: { dry: 1.0, delay: 0, reverb: 0 } });

            /* ③ 重量暗示：低频只留一点，时长比撞击更短 */
            voice({ freq: 220, toFreq: 180, type: 'sine',
                    attack: 0.001, hold: 0.004, release: 0.045,
                    gain: 0.11,
                    fx: { dry: 0.92, delay: 0.015, reverb: 0.04 } });
        },

        /* 删除 / 清除：「噗」
           ------------------------------------------------------------
           场景：点缩略图右上角的 ×、点预览窗的扫帚。

           设计原则：删除类操作不该有「愉悦」或「完成」的暗示。
             · 不用乐音（有音高 = 悦耳 = 像提示成功）
             · 不用 select 那种清脆高频（太轻快）
             · 也不用 nodeLand 的「啪」（那是放置，方向相反）

           合适的质感是「东西被带走时的气流声」：
             一声低沉的、带点「呼」的短促气声 —— 像把纸抽走。

           构成：
             ① 中低频的气声主体（lowpass 800Hz）
                为什么压这么低：低频 + 噪声 = 「噗」，
                这个音区天生不带情绪，属于「中性结束」。

             ② 极短的高频气口（highpass 3500Hz，音量很小）
                只负责让起音有个清晰的边缘，
                没有它，纯低频噪声会听起来像「嗡」而不是「噗」。

             ③ 一点点向下的音高滑落（220 → 150Hz）
                暗示「离开/下沉」。这是唯一用到 voice 的地方，
                幅度很小，不会让整体听起来有旋律感。

           总时长约 0.11 秒 —— 干脆但不像「啪」那么有攻击性。 */
        dismiss: function () {
            /* ★ 只有一层，一次发声
               ------------------------------------------------------------
               上一版用了三层独立声源：
                 noise(噗) + noise(高频气口) + voice(220→150Hz 咚)
               其中那个 voice 是独立音高，人耳直接听成了第二声「咚」，
               于是整个效果变成「噗、咚」两声 —— 与「删除」这种
               一次动作的语义不符。

               现在合并成一条噪声链，靠【滤波器扫频】制造下沉感：
                 · 不做音高滑落（那会产生第二个音）
                 · 而是让 lowpass 的截止频率从 1200Hz 一路降到 300Hz
                   听感是「气声逐渐变闷、被吸走」，是一声内部的运动，
                   而不是两声。

               起音气口也吸收进来了：attack 缩短到 1.5ms，
               高频成分由扫频起点 1200Hz 自然带出，
               不再需要单独一层高频噪声。 */
            noise({ dur: 0.13, gain: 0.26, attack: 0.0015,
                    /* 用低通扫频做「下沉」：
                       起点 1200Hz 有一点气口的亮度，
                       终点 300Hz 只剩闷闷的余气。 */
                    filter: 'lowpass', freq: 1200, q: 0.9,
                    freqSweepTo: 300,
                    fx: { dry: 0.96, delay: 0.015, reverb: 0.08 } });
        },

        /* 节点名称：一声短促的「叩」，像轻敲一块小玻璃片
           ------------------------------------------------------------
           场景：参数面板里点某个节点的名字，把它设为当前选中节点。
           这个动作比「切换工作流」轻，比「点普通按钮」需要更多确认感 ——
           因为它改变的是「接下来要编辑哪个节点」。

           设计要点（与现有音色全部错开）：

           ① 频段：1046Hz（C6）
              现有音色用过 392/440/523/587/659/698/784/880/1175/1568/
              1760/2093/3136，唯独漏了 1046 —— 正好落在「清亮但不刺耳」
              的甜点上，且不会被误认成其他音效。

           ② 波形：三角波
              click 用 sine（太柔）、workflow 用 sine+triangle（偏冷）。
              这里纯三角波有轻微的「木质感」，敲击感比纯正弦清楚，
              又不会像方波那样刺。

           ③ 双音错开 22ms，形成极短的「嗒-嗒」
              两个音相差四度（1046 → 1397），不是和弦，只是「两个触点」，
              听感像指甲轻叩两下玻璃 —— 这是它有别于所有其他音效的地方。

           ④ 时长很短（0.16s），不带长尾
              这是列表里的高频操作，不能拖泥带水。

           ⑤ 音量 0.26：与 click（0.16）比略响，与 start（0.30）接近，
              处在「能听清但不打断」的层次。 */
        nodePick: function () {
            /* ★ 时长与音量都上调（原 release 0.16s / gain 0.26）
               ------------------------------------------------------------
               诊断确认 play() 每次都返回 ok、AudioContext 始终 running，
               说明代码执行没问题 —— 那「偶尔没声音」就只能来自
               声音本身太短太轻，在系统音频层被吞掉：

                 · 0.16 秒的释放，遇到音频调度抖动（几十毫秒）
                   就可能整个落进两次调度的间隙里，听起来像「没响」
                 · 音量 0.056 的输出，在系统音量偏低、耳机灵敏度一般时
                   容易淹没在环境声里

               现在把释放拉到 0.28s、音量提到 0.34，
               可闻时长翻倍、响度提高约 30%，在同样的调度抖动下
               稳定性会明显改善。 */
            voice({ freq: 1046, type: 'triangle',
                    attack: 0.003, hold: 0.02, release: 0.28,
                    gain: 0.34,
                    fx: { dry: 0.90, delay: 0.12, reverb: 0.22 } });
            voice({ freq: 1397, type: 'triangle',
                    attack: 0.003, hold: 0.016, release: 0.22,
                    gain: 0.18, delay: 0.024,
                    fx: { dry: 0.87, delay: 0.10, reverb: 0.18 } });
        }
    };

    /* ============================================================
     *  对外接口
     * ============================================================ */

    /* 属于「消息提示」的音效：会被静音窗口拦截。
       其余（start / finish / click / drop / toggle* / open / close）
       是关键操作音，任何时候都发声。 */
    const MESSAGE_KINDS = { success: 1, error: 1, warn: 1, info: 1 };

    /* ★ 不受全局节流限制的音效
       ------------------------------------------------------------
       这些音效由明确的用户操作触发，而且往往是「一连串事件」的
       最后一步 —— 前面刚播过 click，如果这里被 90ms 的全局节流拦下，
       用户就会觉得「这个操作没声音」。

       典型场景：双击图库缩略图
         pointerdown #1 → click   (0ms)
         pointerdown #2 → click   (180ms)
         dblclick       → zoomIn  (200ms)  ← 距上次仅 20ms，会被节流！
       结果打开大图反而没有「叮」声。

       同音色的去重（THROTTLE_WINDOW）仍然保留，
       避免同一个音效被连续触发时炸成一片。 */
    const NO_GLOBAL_THROTTLE = {
        zoomIn: 1,     /* 大图弹窗：双击时紧跟在 click 之后 */
        compare: 1,    /* 对比弹窗：紧跟在 click 之后 */
        workflow: 1,   /* 工作流切换：紧跟在 click 之后 */
        /* 节点名点选：这一条是后来补的。
           ------------------------------------------------------------
           用户反馈「偶尔点了没声音」，实际有两条路径会撞上节流：
             · 快速连点两个不同节点（间隔 < 90ms）
             · 刚点过别的按钮（如折叠箭头）再点节点名
           此外它自己还有 320ms 的同音色去重，连续点同一节点也静音。

           节点名是列表里的高频操作，用户预期「点一下就该有反馈」，
           被节流拦掉会显得功能时灵时不灵。
           所以把它移出全局节流，并把自身去重窗口压到很短（见下）。 */
        nodePick: 1
    };

    /* 个别音效需要更短的同音色去重窗口。
       nodePick 是列表高频点击，320ms 太长 —— 快速点几个节点时会漏掉中间几个。
       压到 70ms：足以防止同一次点击被重复触发，又不会吞掉连续的有效操作。 */
    const SHORT_THROTTLE = { nodePick: 70 };

    /**
     * 播放音效。
     * @returns {string} 诊断结果：'ok' | 'disabled' | 'unknown' | 'muted'
     *                   | 'global-throttle' | 'same-throttle' | 'no-ctx' | 'error'
     *   返回非 'ok' 时说明没出声，值表示被哪一步拦下 ——
     *   排查「偶尔没声音」时非常有用。
     */
    function play(kind) {
        if (!_enabled) return 'disabled';
        const fn = PRESETS[kind];
        if (!fn) return 'unknown';

        /* 静音窗口内：消息音一律不响（关键音不受影响） */
        if (MESSAGE_KINDS[kind] && isMuted()) return 'muted';

        const now = (global.performance && performance.now)
            ? performance.now() : Date.now();

        /* 全局节流：只对普通音效生效 */
        if (!NO_GLOBAL_THROTTLE[kind] && now - _lastPlayAt < MIN_INTERVAL) {
            return 'global-throttle';
        }

        /* 同音色去重：所有音效都保留，防止连点炸音。
           窗口长度可以按音效覆盖 —— 高频列表操作需要更短的窗口，
           否则连续点击会被吞掉中间几次。 */
        const sameWindow = SHORT_THROTTLE[kind] || THROTTLE_WINDOW;
        const lastSame = _lastByKind[kind] || 0;
        if (now - lastSame < sameWindow) return 'same-throttle';

        const ctx = ensureCtx();
        if (!ctx) return 'no-ctx';

        /* ★ 上下文挂起时必须等 resume 完成再发声
           ------------------------------------------------------------
           这是「偶尔没声音」的真正原因。

           resume() 是【异步】的。原来这里调完就立刻往下走、
           马上 new Oscillator 并 start(ctx.currentTime) ——
           但如果上下文还处于 suspended，currentTime 是【冻结】的，
           新声音的起始时间全落在同一个冻结时刻上，
           等上下文真正恢复时，这些音要么一起挤在一点，要么已经过期，
           听感就是「这一次没响」。下一次点击时上下文早已就绪，于是又正常了
           —— 正好是「时有时无、概率不低」的表现。

           修法：检测到 suspended 时，先 await resume()，再发声。
           play() 因此变成 async（调用方都不依赖返回值，安全）。 */
        function _doPlay() {
            _lastPlayAt = now;
            _lastByKind[kind] = now;
            try { fn(); } catch (e) { return 'error'; }
            return 'ok';
        }

        if (ctx.state !== 'running') {
            /* 先标记占用，避免 resume 期间被其他调用重复触发同一音效 */
            _lastPlayAt = now;
            _lastByKind[kind] = now;

            const _rv = function () {
                try { fn(); } catch (e) { return 'error'; }
                return 'ok';
            };

            try {
                const p = ctx.resume();
                /* resume 在某些浏览器里返回 undefined（旧实现），要兼容 */
                if (p && typeof p.then === 'function') {
                    return p.then(function () {
                        /* ★ resume 之后 currentTime 才恢复走动。
                           fn() 内部会读 ctx.currentTime 作为起点，
                           所以必须等这个 then 执行，不能提前调。 */
                        return _rv();
                    }).catch(function () {
                        /* resume 失败（如用户尚未交互）：尽力播一次 */
                        return _rv();
                    });
                }
                /* 没有返回 Promise：同步执行，声音会随上下文恢复一起播放 */
                return _rv();
            } catch (e) {
                return _rv();
            }
        }

        return _doPlay();
    }

    function setEnabled(on) {
        _enabled = !!on;
        try { localStorage.setItem(STORAGE_KEY, _enabled ? '1' : '0'); } catch (e) { }
    }

    function isEnabled() { return _enabled; }

    function setVolume(v) {
        _volume = Math.max(0, Math.min(1, Number(v) || 0));
        if (_master) {
            try { _master.gain.value = _volume; } catch (e) { }
        }
    }

    function getVolume() { return _volume; }

    bindAutoUnlock();

    global.UiSound = {
        play: play,
        unlock: unlock,
        setEnabled: setEnabled,
        isEnabled: isEnabled,
        setVolume: setVolume,
        getVolume: getVolume,
        /* 静音窗口：执行期间屏蔽消息提示音，避免连成一串 */
        muteFor: muteFor,
        unmute: unmute,
        isMuted: isMuted,
        /* 调试用：把内部状态吐出来，便于排查「偶尔没声音」 */
        _debugState: function (kind) {
            const now = (global.performance && performance.now) ? performance.now() : Date.now();
            return {
                enabled: _enabled,
                ctxState: _ctx ? _ctx.state : 'null',
                /* ★ currentTime：音频时钟。
                   上下文挂起时它会【停住不动】。
                   连点两次看这两个值有没有变，就能确认时钟是否在走 ——
                   这是判断「声音被冻结」的关键指标。 */
                currentTime: _ctx ? Math.round(_ctx.currentTime * 1000) / 1000 : null,
                masterGain: _master ? _master.gain.value : null,
                volume: _volume,
                muted: isMuted(),
                sinceLastPlay: Math.round(now - _lastPlayAt),
                sinceSame: kind ? Math.round(now - (_lastByKind[kind] || 0)) : null,
                kind: kind || null
            };
        }
    };

})(window);

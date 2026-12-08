/* ⚠️ 本文件由测试台 gen-injected-rules.mjs 从 content/clipforge-site-rules.js **整份生成**，
   **不要手改** —— 手改会在下次生成时被覆盖，且会让两个世界重新分叉。
   要改规则：改 content/clipforge-site-rules.js（唯一真相来源），然后跑
     cd "D:\新建文件夹 (3)\dsh-workspace\clipforge-test-20261008"
     node gen-injected-rules.mjs
   为什么两份：content 那份给扩展页（sidebar/popup/settings）加载，
   本文件由 manifest 注册为 <all_urls> 内容脚本（ISOLATED）—— 见 manifest.json 的 content_scripts。
   历史教训：两份手工维护时**已分叉两次**（内置规则缺 7 站/缺全部新键；
   content 有 sniffBlock/thumbPath 回填而 injected 有 titleClean 解释器与 hook 桥，互不包含）。 */
/* ============================================================================
   ClipForge — 站点规则引擎（远程热更新）
   ---------------------------------------------------------------------------
   ★ 移植来源：本机已有实现
       D:\新建文件夹 (3)\dsh-workspace\chrome-ext-2026\ext-ytt\site-rules.js
       （其 TikTok 取数逻辑源自 Chrome 商店 "Easy TikTok Video Downloader
         (Remove Watermark)" v5.3.5 的解包实现）
     保留原作者的三个关键设计：
       ① HMAC-SHA256 验签 + 版本号只许前进（防服务器被改 / 中间人塞规则 / 回滚）
       ② 三级兜底：远程(有效) → 本地缓存(验签) → 内置默认
       ③ 取数**不阻塞 UI**：同步给内存/内置，远端刷新在后台静默做
     改动：规则键前缀 ytt_* → cf_*，全局对象 YTTRules → CF_RULES，
           并补充抖音规则（B站规则一并移植，登录态 DASH 高画质用得上）。

   规则形状（远程 JSON = { payload:{version, sites:[...]}, sig:"<hex>" }）：
     { id, match(正则), strategy:'page-json', params:{ …见下 } }
   page-json 的 params 全部来自远程，站点改版只改 JSON，不必重新发版。
   ========================================================================== */
(() => {
  'use strict';
  // ★ 这个模块同时被 Service Worker（importScripts）和页面（<script>）加载。
  //   SW 里没有 window，所以统一用 globalThis 挂载；
  //   若这里直接写 window，importScripts 抛错会连带整个 SW 启动失败。
  const G = typeof globalThis !== 'undefined' ? globalThis
          : (typeof self !== 'undefined' ? self : window);
  if (G.CF_RULES) return;

  /* ---------------- 远程配置 ---------------- */
  // 规则源地址：**写死**，不支持运行时覆盖。
  //   原来可以用 chrome.storage.local.cf_rules_url 指向任意 URL —— 配合下面这个
  //   客户端可读的共享密钥，等于「拿到扩展就能把取数源换成自己签的包」，已去掉。
  //   要换域名请改这里重新打包；本地调试用 hosts 或改常量。
  const RULES_URL = 'https://rules.facailo.xyz/site-rules.json';
  const CACHE_KEY = 'cf_site_rules';
  const CACHE_TTL_MS = 30 * 60 * 1000;   // ★ 30min（原 6h：面板长期开着就一直是旧规则）        // 6h 内不重复拉
  // 与发布端共用同一密钥（客户端共享密钥：防的是服务器被改/中间人，不是防逆向）
  const RULES_HMAC_KEY = 'a83de5bb20ce67380ab80b61aa0c4bb5d7d0b1042e99a3994fbb309ec9e8f385';

  /* ---------------- 内置默认规则（离线永远可用） ---------------- */
  const DEFAULT_RULES = {
    version: 1,
    updated: '2026-09-29',
    sites: [
      {
        id: 'twitch', match: 'twitch\\.tv', strategy: 'sniff',
        params: { pageMeta: { mediaTokenRe: '/nauth/([^/]+)/' } },
      },
      /* ---------- YouTube（2026-10-11 加入远程）----------
         ⚠️ 本条目**不负责提取**：YouTube 的档位来自 injected/youtube.js（996KB 上游提取器），
         这里的条目只承载「站点逻辑数据」三段，让它们能随远程规则下发：
           · detail    —— 哪些 URL 算视频页（watch?v= / shorts / live / embed / youtu.be 短链）
           · pageMeta  —— 页面元数据探针（读 ytInitialPlayerResponse.videoDetails）
           · fragments —— 碎片行过滤阈值
         改 YouTube 的这三类行为 → 只改这段 JSON → sync-source → deploy-rules → 不发版。 */
      {
        id: 'youtube',
        match: '(youtube\.com|youtu\.be)',
        strategy: 'page-json',
        params: {
          detail: {
            path: ['/shorts/([\\w-]{6,})', '/live/([\\w-]{6,})', '/embed/([\\w-]{6,})'],
            query: ['v'],
            hostPath: { 'youtu.be': '^/([\\w-]{6,})' },
            minLen: 6,
          },
          /* ★ THUMB_TEMPLATE（2026-10-12）：确定性封面地址（视频 id 已知就必然有封面）——
             原来写死在 platforms/youtube.js 与引擎兜底两处；现在改尺寸/域名只改这条 JSON。 */
          desktop: { enabled: true, idFromThumb: '/vi/([\\w-]{6,})/',
            pageTemplate: 'https://www.youtube.com/watch?v={id}',
            pageMatch: '^https://www\\.youtube\\.com/watch\\?v=[\\w-]{6,}' },
          thumbTemplate: 'https://i.ytimg.com/vi/{id}/hqdefault.jpg',
          pageMeta: {
            global: 'ytInitialPlayerResponse',
            idPath: 'videoDetails.videoId',
            titlePath: 'videoDetails.title',
            durPath: 'videoDetails.lengthSeconds',
            thumbPath: 'videoDetails.thumbnail.thumbnails',
            stableTitle: true,
            pollMs: 300,
            pollMax: 40,
          },
          fragments: { durTolSec: 2, sizeRatio: 0.5 },
          /* ★ 字幕轨探针（数据驱动，2026-10-11）：原先写死在 platforms/youtube.js 的 subsFunc。
             零网络请求：读页面现成的 ytInitialPlayerResponse.captions.captionTracks；
             备用源 = 播放器自己的 tracklist。执行者是引擎的通用探针 DATA_SUBS_FN。 */
          subs: {
            globals: ['ytInitialPlayerResponse'],
            paths: ['captions.playerCaptionsTracklistRenderer.captionTracks', 'playerCaptionsTracklistRenderer.captionTracks'],
            fallbackPlayer: { elementId: 'movie_player', getOption: ['captions', 'tracklist'] },
            langPath: 'languageCode',
            kindPath: 'kind',
            namePaths: ['name.simpleText', 'name.runs.0.text'],
            urlPath: 'baseUrl',
            urlSuffix: '&fmt=vtt',
            requireLang: true,
          },
          /* ★ item ③ 分组键数据化（2026-10-11）：原先写死在 platforms/youtube.js 的两个函数。
             执行者是引擎 keyOf 里的通用数据分支（不含站点名）。 */
          group: {
            sourceIdentityFirst: true,
            firstByType: { youtube_format: 'format:{hash}' },
            /* 当前页视频的轨（完整行 + 它的音视频轨）归到同一个键 —— 它们的标题一个是原版、
               一个是翻译版（页面标题），按标题归类会分成两行（用户报"点下载多出两行"）。 */
            pageVideo: {
              prefix: 'ytid:',
              durTolSec: 2,
              stripSuffix: '\\s*[-|–—]\\s*youtube\\s*$',
            },
            /* 兜底标题（页面标题）当键：同页当前视频的多条通路首绘即合并，不依赖标题/URL 到达时间 */
            fallbackTitle: {
              prefix: 'yt:',
              flag: 'isYoutube',
              typeRe: 'youtube_format',
              stripSuffix: '\\s*[-|–—]\\s*(youtube|youTube)\\s*$',
              lower: true,
            },
          },
        },
      },

      /* ---------- TikTok ---------- */
      {
        id: 'tiktok',
        match: 'tiktok\\.com',
        strategy: 'page-json',
        /* ★ FEED_FROM_INDEX：首页/列表页 URL 里没有 video id，规则只按 id 取一条
           → 永远取不到（实测 matched:true / ok:false / why:no-vid）。
           打开这个开关后，引擎会把注入脚本累积的 __cfTTIndex 条目整理成多条 feed 媒体。 */
        feedFromIndex: true,
        feedMax: 12,
        /* ★ DETAIL_RELATED_GATE（2026-10-13，用户：「内页就显示50几个出来」）：
           详情页不再收集"相关视频"。竞品 Easy TikTok 在详情页只认 URL 里那个 id 的那一条
           （injex.js：`String(itemStruct.id) === n ? itemStruct : null`）。
           本项目 §5 验收第 1 条也要求：竖向 feed 页收敛为当前这一条，不得几十行洪泛。
           缺省（不写该键）= 原行为；'delta' = 首次不发、滚动只发新增。 */
        detailRelated: false,
        params: {
          /* ★ TIKTOK_PAGEMETA（2026-10-13，修「同视频两行 + 无 Saved」）：
             根因：TikTok 没配 pageMeta → state.pageMeta 恒 null（实测 __cfPageMetaDump hasPageMeta=false）
             → pageId 为空 → keyOf 第4条（group.pageVideo）失败 → 规则行与 feed 行拿不同键 → 面板 2 行；
             下载完成态只挂 feed 行 → 规则行永远不显示 Saved。
             数据源实测（与竞品 Easy TikTok injex.js 逐字一致）：
               __$UNIVERSAL_DATA$__.__DEFAULT_SCOPE__["webapp.video-detail"].itemInfo.itemStruct
               .id = URL 里的 id ✓  .desc = 真实标题 ✓  .video.duration = 265 ✓
             回退：删掉本对象（纯数据，远程可改）。 */
          pageMeta: {
            global: '__$UNIVERSAL_DATA$__',
            /* PAGEMETA_IDRE：TikTok 的 id 在 /@user/video/<id>（引擎原正则只认 YouTube 的 ?v=） */
            idRe: '/(?:video/|modal_id=)(\\d{6,})',
            /* PICK_ARRAY_PATH_RULE：键名 `webapp.video-detail` 含点，字符串路径会被 split('.') 拆坏 → 用数组路径 */
            idPath: ['__DEFAULT_SCOPE__', 'webapp.video-detail', 'itemInfo', 'itemStruct', 'id'],
            titlePath: ['__DEFAULT_SCOPE__', 'webapp.video-detail', 'itemInfo', 'itemStruct', 'desc'],
            durPath: ['__DEFAULT_SCOPE__', 'webapp.video-detail', 'itemInfo', 'itemStruct', 'video', 'duration'],
          },
          /* ★ SNIFF_BLOCK（P1′／S3「站点能力表」，2026-10-10）：该站页面上的**装饰性资源**特征——
             嗅探到也不该当视频列出来。实测 TikTok `/obj/…/tiktok/webapp-desktop/playback1.mp4`
             是页面装饰视频，被收进来后用户"下载成功"但内容完全不对（193KB）。
             放进规则 = **改一站只改一条数据**，共享代码里不再出现站点字符串（竞品 VDH 的
             `remote_behaviours.websites` 就是同一个范式）。判据：仍要求与通用资源路径
             SITE_ASSET_RE(`/obj|static|assets|rsrc/`) 同时命中，避免误伤 CDN 正片。 */
          sniffBlock: ['webapp[-_]?(desktop|main)', 'playback\\d*\\.mp4'],
          /* ══════════════════════════════════════════════════════════════════
             ★ item ② 站点逻辑数据化（2026-10-11）：把原先写在 content/platforms/tiktok.js 里的
             activeProbe / singleFilter / needsActive 三段 JS **搬成数据**。
             执行者是引擎里**不含站点名**的通用解释器
             （capsDetail / DATA_ACTIVE_FN 的 fiber 源 / dataPanelFilter / needsActiveOf）。
             ══════════════════════════════════════════════════════════════════ */
          /* 内页判定：/video/<id> 或 ?modal_id=<id>（详情页是浮在 feed 上的模态） */
          detail: {
            path: ['/video/(\\d{6,})'],
            query: ['modal_id'],
            minLen: 6,
          },
          /* 当前条目探针：TikTok 的 feed DOM 里没有 /video/ 链接、URL 也没有 id →
             只能从 React fiber 的 memoizedProps/State 里扫 item id。 */
          active: {
            sources: [
              {
                from: 'fiber',
                containerSelector: '[data-e2e="recommend-list-item-container"]',
                playingOnly: true,
                idKeys: ['id', 'itemId', 'awemeId', 'videoId', 'item_id'],
                idRe: '^\\d{8,}$',
                maxHops: 30,
              },
            ],
            videoSelector: 'video',
          },
          /* 分组键：feed 条目（page_feed）是**彼此独立的视频**，不能因标题相同并成一行（实测 30 条被并成 1 行） */
          group: {
            firstByType: { page_feed: 'feed:{hash}' },
          },
          /* 选行/累积：详情页用 site: 行优先；feed 页按当前条目 feed hash 命中；
             /explore 网格页放行（按原样累积）；needsActiveWhen:'feed' = 只有 feed 页要探针门控 */
          panel: {
            mode: 'accumulate',
            /* ★ LIST_PAGE_NO_CAPTURE（2026-10-11，用户：「抖音和 tiktok 的主页列表不要抓取视频」）：
               撤掉 passthroughPath:'/explore(/|$)' —— /explore 是**探索网格页（列表页）**，
               原来它"按原样累积"会把几十行铺出来（实测 peak=34）。
               现在走 accumulate + needsActiveWhen:'feed' 门控：拿不到当前条目就不铺整表。
               注意：抖音 /jingxuan（**推荐页**）的放行保留 —— 用户明确说推荐页不算列表页。 */
            needsActiveWhen: 'feed',
            /* ★ LIST_PAGE_NO_CAPTURE（2026-10-11）：**点名**列表/网格页 —— 一律不列。
               /explore 探索网格、/@user 作品列表页（含子路径）；首页推荐流 /foryou 不在内 ✓。
               ⚠️ 正则里**不要写反斜杠**（JS 字符串字面量会吃掉单反斜杠；本表达式刻意不用）。 */
            listPath: '/explore|/@[^/]+',
            currentBy: ['feedHash', 'durSec'],
            currentByDetail: ['siteRow', 'feedHash', 'durSec'],
            keepSeen: true,
            /* Only the current video enters the visited list. Profile preloads and
               background related-video batches must not become visible on entry.
               keepSeen retains videos actually selected on subsequent detail pages. */
            accumulateNew: false,
            feedHashPrefix: 'media_hash_feed_',
          },
          /* ★ item ① 接口累积索引（数据驱动，2026-10-11）：原来写死在
             injected/tiktok-api-index.js 里的"拦哪些接口 / 列表字段 / id 字段"现在全在这。
             执行者是**通用**注入器 injected/clipforge-api-index.js（不含站点名）。
             配置由 ISOLATED 侧 postMessage 递过去（MAIN world 没有 chrome.*）。 */
          hook: {
            url: '/api/.*(?:item_list|item/detail|explore|related)',
            listPaths: ['itemList', 'data.itemList', 'item_list'],
            idField: 'id',
            global: '__cfTTIndex',
            max: 500,
            minLen: 40,
            seed: {
              elementId: '__UNIVERSAL_DATA_FOR_REHYDRATION__',
              scopePath: '__DEFAULT_SCOPE__',
              requireAny: ['video', 'itemInfo'],
            },
          },
          // ★ 关键：window.__UNIVERSAL_DATA_FOR_REHYDRATION__ 是空对象，
          //   必须读那个 <script id="__UNIVERSAL_DATA_FOR_REHYDRATION__"> 元素的 textContent
          elementId: '__UNIVERSAL_DATA_FOR_REHYDRATION__',
          globalNames: ['__$UNIVERSAL_DATA$__', '__UNIVERSAL_DATA_FOR_REHYDRATION__'],
          rootPath: '__DEFAULT_SCOPE__|webapp.video-detail|itemInfo|itemStruct',
          idFromUrl: '/video/(\\d{6,})',
          titleField: 'desc',
          videoField: 'video',
          /* ★ EMPTY_HINT_DATA（2026-10-12）：引导文案数据化（原写在 platforms/tiktok.js 的
             emptyHint 函数，三个分支）。语义与原版一致：feed 页提示"只跟随当前那条"，
             详情页提示"档位还没取到"，其它页不提示。 */
          emptyHint: {
            feed: 'Play the current video to see download options, or open its video page.',
            detail: 'Reading video formats. Wait a moment or refresh the page. Sign in if the options stay empty.',
            other: '',
          },
          /* ★ 封面（2026-10-11）：SSR JSON 的 itemStruct.video 下有三个候选；
             多候选用 '|' 分隔（__extractInPage 支持），值可能是字符串或数组。 */
          thumbPath: 'video.cover|video.originCover|video.dynamicCover',
          /* ★ [5t8] SPA 接口累积索引。
             背景：TikTok 站内切换视频（SPA）后 SSR 数据**不更新**，上面那条
             rootPath 会一直解析到**第一个**视频 → 面板停在旧视频 / 显示空。
             页面侧的 injected/tiktok-api-index.js（MAIN world / document_start）
             把 /api/related/item_list/ 与 /api/prefetch/explore/item_list/ 响应里的
             itemList[] 按视频 id 累积索引到 window.__cfTTIndex。
             引擎会**优先**用 window.__cfTTIndex[URL里的视频号] 当 root，
             未命中再落回上面的 SSR 路径（两处逻辑见 extractInPage 的 apiIndex 段）。 */
          /* ★ titlePrefix（2026-10-11）：首页 feed 兜底标题的前缀（原来硬编码在 clipforge-site-page.js） */
          apiIndex: { global: '__cfTTIndex', idRe: '/video/(\\d{6,})', titlePrefix: 'TikTok' },
          /* ★ [5t9] 镜像跳过：PlayAddr.UrlList 里 v16-webapp-prime 实测恒 403
             （Akamai Access Denied），v19-webapp-prime 同一条能 200。
             不跳过就会永远取到被封的那条 → 下载 0 字节。 */
          mirrorSkip: ['v16-webapp-prime'],
          tiers: [
            // ① 列表/详情接口的 video.bitrateInfo[]：每档自带 PlayAddr{Width,Height,UrlList}
            //    竖屏（Height>Width）时 labelMode=minWH 会改用 UrlKey 里的 "1080p"，
            //    正合这一档的形态（实测 UrlKey 形如 ..._bytevc1_1080p_1298607）。
            { from: 'video.bitrateInfo', per: true, urlPath: 'PlayAddr.UrlList', labelPath: 'PlayAddr', sizePath: 'PlayAddr.DataSize', labelMode: 'minWH', codecPath: 'CodecType', note: 'nowm' },
            // ② SSR itemStruct 的 video.playAddr（字符串）
            { from: 'video', per: false, urlPath: 'playAddr', labelMode: 'rootMinWH', codecPath: 'codecType', sizePath: 'size', note: 'nowm' },
            // ③ 接口 itemStruct 的 video.PlayAddrStruct{Width,Height,UrlList}
            //   （接口形态里没有 video.playAddr，只有 PlayAddrStruct，缺这档会少一条）
            { from: 'video', per: false, urlPath: 'PlayAddrStruct.UrlList', labelPath: 'PlayAddrStruct', sizePath: 'PlayAddrStruct.DataSize', labelMode: 'minWH', codecPath: 'codecType', note: 'nowm' },
            // ④ 水印版（部分视频才有 video.downloadAddr）
            { from: 'video', per: false, urlPath: 'downloadAddr', labelMode: 'rootMinWH', codecPath: 'codecType', sizePath: 'size', note: 'wm' },
          ],
          mirrorIndex: 0,
          sort: ['wm-last', 'h264-first', 'height-desc'],
          filenamePrefix: 'tiktok',
          patchHeaders: 'page',
          hintZh: '来自 TikTok 页面数据（{n} 档）· 已按 h264 优先排序，水印版排最后',
          hintEn: 'From the TikTok page data ({n} option(s)) · h264 first, watermarked last',
        },
      },

      /* ---------- 抖音（web 版真实结构，实测 2026-09-29 登录态）----------
         RENDER_DATA 是 URL-encoded 的 JSON，顶层只有 **app**：
           app.videoDetail.desc                    → 标题
           app.videoDetail.video.playAddr          → array[2]（主档）
           app.videoDetail.video.playAddrH265      → array[2]（HEVC）
           app.videoDetail.video.bitRateList[0..2].playAddr → 多档直链
           app.videoDetail.video.bitRateAudioList  → 音频轨
         ★ 之前写的是「loaderData|video_(id)/page|videoInfoRes|item_list|0」+ play_addr.url_list.0
           （移动端字段名），实测 rootPath 试探**全部 null**，一条都取不到。 */
  {
    id: 'douyin',
    match: 'douyin\\.com',
    strategy: 'page-json',
        /* ★ DOUYIN_DETAIL_GATE（2026-10-13）：与 tiktok 对齐 ——
           抖音走同一套 feed 通路（apiIndex.global=__cfDYIndex）且 panel.keepSeen:true，
           原来 feedMax 缺省被算成 100、且详情页也收集"相关视频" → 同样会累积成几十行。
           本项目 §5 验收第 1 条要求：竖向 feed 页收敛为当前这一条，不得几十行洪泛。
           回退：删掉这两行即可（纯数据，远程可改）。 */
        feedMax: 12,
        detailRelated: 'delta',
    /* ★ DOUYIN_PARAMS_NEST：以下全部必须放在 params 里。
       规则形状是 { id, match, strategy, params:{…} }，引擎读的是 rule.params
       （clipforge-site-page.js：const P = rule.params || {}）。
       放在顶层等于没配 → P.tiers 是 undefined → 提取器收到空 tiers → 0 档。
       实测佐证：用硬编码参数直调真实提取器得 n=24，走规则路径却是 n=0。 */
    params: {
      /* ★ SNIFF_BLOCK（P1′／S3）：抖音页面上的装饰性资源特征（原来是**硬编码**在共享面板
         `clipforge-v3-ui.js` 的 SITE_UI_RE 里 —— 典型"改一站会影响另一站"的写法）。
         实测抖音视频页嗅探到的：`lf-douyin-pc-web.douyinstatic.com/obj/douyin-pc-web/uuu_265.mp4`
         （199KB 静态 UI 动画）、`lf6-effectcdn-tos.byteeffecttos.com/obj/ies.fe.effect/…`（特效素材）
         —— 都是可下载的 mp4 但内容不是视频。搬到规则后：改抖音只改这一条数据。 */
      sniffBlock: ['douyin-pc-web', 'uuu_\\d+\\.mp4', 'effecttos', 'ies\\.fe\\.effect'],
      /* ★ DOUYIN_API_INDEX：抖音已迁到 PACE/RSC —— 实测 RENDER_DATA（208KB）里
         只有环境/配置（searchProps/ua/abTestData/user/country…），
         __pace_f（RSC 621KB）里也没有视频数据（aweme ids: [] / play_addr: false）。
         所以改走**接口累积索引**（与 TikTok 同一套路）：
         injected/douyin-api-index.js 在 MAIN world 拦 /aweme/v1|v2/web/* 的响应，
         把 aweme_list[] 按 aweme_id 累积到 window.__cfDYIndex。
         ⚠️ URL 里的视频号有两种形式：/video/<id> 和 ?modal_id=<id>（实测后者是主流）。 */
      /* Profile vid identifies a highlighted card; only an opened modal is a detail page. */
      captureBlock: '^https?://[^/]+/user/(?![^#]*[?&](?:modal_id|aweme_id)=\\d{6,})',
      apiIndex: { global: '__cfDYIndex', idRe: '(?:/video/|modal_id=)(\\d{6,})' },
      elementId: 'RENDER_DATA',
      globalNames: ['RENDER_DATA', '__INITIAL_STATE__'],
      rootPath: 'app|videoDetail',
      /* ★ SNAKE_CASE：接口返回的是**蛇形**字段（实测）：
           item.aweme_id / item.desc / item.duration(ms)
           item.video.play_addr.url_list[] / item.video.bit_rate[]
           bit_rate[i] = { gear_name, bit_rate, FPS, play_addr:{ width, height, url_list } }
         原来写的是驼峰（bitRateList/playAddr），那是 RENDER_DATA 时代的字段，对不上。 */
      titleField: 'desc',
      videoField: 'video',
      idField: 'aweme_id',
      /* 接口给的是**毫秒** */
      durationIn: 'ms',
      tiers: [
        { from: 'video.bit_rate', per: true, urlPath: 'play_addr.url_list', sizePath: 'play_addr.data_size',
          labelPath: 'play_addr', labelMode: 'minWH', codecPath: 'format', note: 'nowm' },
        { from: 'video', per: false, urlPath: 'play_addr.url_list', sizePath: 'play_addr.data_size', labelMode: 'rootMinWH', note: 'nowm' },
        { from: 'video', per: false, urlPath: 'play_addr_h264.url_list', sizePath: 'play_addr_h264.data_size', labelMode: 'rootMinWH', note: 'nowm' },
        { from: 'video', per: false, urlPath: 'download_addr.url_list', sizePath: 'download_addr.data_size', labelMode: 'rootMinWH', note: 'wm' },
      ],
      rewriteRules: [{ from: '/playwm/', to: '/play/' }],
      /* ★ FEED_DSL_V2（2026-10-11）：**累积索引 → 面板行**这条通路（page_feed）专用的三个键。
         为什么单独一套而不是复用 tiers/durationIn/thumbPath：TikTok 也有 tiers，
         复用会让它被判成"有 feed DSL"从而跳过自己的 bitrateInfo 分支（实测打断 TikTok）。
         专属键只有抖音会设 → 其它站通路逐字节不变。 */
      feedTiers: [
        { from: 'video.bit_rate', per: true, urlPath: 'play_addr.url_list', sizePath: 'play_addr.data_size',
          labelMode: 'minWH', note: 'nowm' },
        { from: 'video', per: false, urlPath: 'play_addr.url_list', sizePath: 'play_addr.data_size', labelMode: 'rootMinWH', note: 'nowm' },
        { from: 'video', per: false, urlPath: 'play_addr_h264.url_list', sizePath: 'play_addr_h264.data_size', labelMode: 'rootMinWH', note: 'nowm' },
      ],
      feedDurationIn: 'ms',
      feedThumbPath: 'video.cover.url_list|video.origin_cover.url_list|video.dynamic_cover.url_list',
      /* ★ 封面路径（2026-10-11，用户：「抖音没有缩略图」）：接口是**蛇形**，且封面在 url_list[] 里。
         多候选用 '|' 分隔（引擎/feed 通路都支持）。 */
      thumbPath: 'video.cover.url_list.0|video.origin_cover.url_list.0|video.dynamic_cover.url_list.0',
      /* ★ COVER_PROBE（2026-10-12，用户：「抖音没有缩略图」）：抖音页面**没有任何 og 标签**
         （实测 22s 内 og:* 为空）→ og 兜底对它无效；封面只在接口数据里。
         hook 已把 aweme 累积到 __cfDYIndex（按 aweme_id 为键）→ 按 URL 里的视频号取那一条。
         ⚠️ 正则写**双反斜杠**：JS 字符串字面量里单反斜杠会被吃掉（本项目踩过）。 */
      /* ★ EMPTY_HINT_DATA（2026-10-12）：引导文案数据化（原写在 platforms/douyin.js）。
         详情页给空串 = 不覆盖 site.hint 的真实失败原因。 */
      emptyHint: {
        detail: '',
        other: 'Open a video on its own page to see download options.',
      },
      coverProbe: {
        global: '__cfDYIndex',
        idRe: '(?:modal_id=|/video/)(\\d{6,})',
        path: 'video.cover.url_list|video.origin_cover.url_list|video.dynamic_cover.url_list',
      },
      sort: ['wm-last', 'h264-first', 'height-desc'],
      filenamePrefix: 'douyin',
      patchHeaders: 'page',
      hintZh: '来自抖音接口数据（{n} 档）· 已去水印并按兼容性排序',
      hintEn: 'From the Douyin API ({n} option(s)) · watermark-free',
      /* ══════════════════════════════════════════════════════════════════
         ★ P1 数据驱动（2026-10-11，用户：「最极致的做到能远程发版」）
         下面三段把原先写在 content/platforms/douyin.js 里的 **JS 逻辑**搬成了**数据**：
         引擎侧解释器（clipforge-v3-ui.js 的 capsDetail / DATA_ACTIVE_FN / dataPanelFilter）
         **不含任何站点名**，站点差异全部由这里的配置表达 →
         改抖音只改这段 JSON → sync-source → deploy-rules → **扩展不用改代码、不用发版**。
         ══════════════════════════════════════════════════════════════════ */
      /* 内页判定：/video/<id> 或 ?modal_id=<id>（含 /jingxuan、/user 等入口的弹层） */
      detail: {
        path: ['/video/(\\d{6,})', '/note/(\\d{6,})'],
        exclusive: true,
        query: ['modal_id', 'aweme_id'],
        minLen: 6,
      },
      /* 当前视频探针：URL 拿 id → 从注入脚本的累积索引取 desc/duration → DOM 兜底时长/地址 */
      active: {
        sources: [
          { from: 'urlQuery', key: 'modal_id' },
          { from: 'urlPath', re: '(?:/video/|modal_id=)(\\d{6,})' },
          { from: 'index', global: '__cfDYIndex', idFrom: 'urlQuery:modal_id',
            fields: { desc: 'desc', durMs: 'duration' } },
          /* ★ DOUYIN_FIBER_SRC（2026-10-13，修 modal_id 0 行）：实测 /jingxuan?modal_id=<id> 时
             抖音不为该视频发详情接口 → __cfDYIndex 里没有它（idxN=52 hasTarget=false）
             → apiIndex 兜底无 root → siteFormats ok:false → 面板 0 行（而 /video/<id> 有 26 档）。
             数据在 React fiber 里：…pendingProps.videoDetail.awemeId = 该 id（实测路径）。
             引擎已有 from:'fiber' 源（v3-ui L4672-4729，参数全来自数据）→ 这里补一条。
             回退：删掉本对象即可（纯数据，远程可改）。 */
          {
            from: 'fiber',
            containerSelector: '#RENDER_DATA, [id="RENDER_DATA"], body',
            idKeys: ['awemeId', 'aweme_id', 'groupId'],
            idRe: '^\\d{8,}$',
            maxHops: 40,
            maxDepth: 12,
            playingOnly: false,
  /* FIBER_DEEP_ID：抖音的 id 在 pendingProps.videoDetail.awemeId（嵌套）→ 需递归扫 */
  deepId: true,
          },
        ],
        videoSelector: 'video',
      },
      /* 面板选行：进入一条 → 切换 +1 → 新的在最前；主页（非内页）一律不列 */
      panel: {
        /* ★ DOUYIN_LISTPATH（2026-10-13，修 /jingxuan 洪泛）：
           依据 clipforge-v3-ui.js L4837："needsActiveWhen:'feed' 对 /explore 不生效）
           → 只有点名式 listPath 能拦住"。抖音的 / 会 302 到 /jingxuan（实测），故一处覆盖主页与精选页。
           对照 TikTok 的 listPath '/explore|/@[^/]+ → A.explore 收敛 0 行 + 正确提示（验收套件断言）。
           回退：删掉这一行（纯数据，远程可改）。 */
        listPath: '/jingxuan|/user/|^https?://[^/]+/?$',
        mode: 'accumulate',
        notDetail: 'single',
        /* ★ GRID_PASSTHROUGH（2026-10-11，用户：「https://www.douyin.com/?recommend=1 这里面也抓取不到」）：
           /jingxuan（推荐/精选）是**瀑布流网格页**，没有"在播视频" → 站点规则给不出档位；
           而 notDetail:'single' 会把**嗅探到的行也一起清掉**（实测 after 恒为 0，
           而 before 已 0→2→4→5→6）。这里对网格/推荐/首页放行 = 返回 null（按原样累积），
           与 TikTok 的 passthroughPath:'/explore(/|$)' 是同一机制。
           ⚠️ 代码里 passthroughPath 的判定在 notDetail **之前**，所以放行优先。 */
        /* ⚠️ 正则必须写**双反斜杠**：JS 字符串字面量里 '\.' 求值成 '.'、'\?' 求值成 '?' —— */
        /*    单反斜杠会在生成 JSON 时被吃掉，正则变成 Invalid group 并被 try/catch 静默吞掉。 */
        passthroughPath: '^https?://(www\\.)?douyin\\.com/(\\?|$|jingxuan|discover|recommend)',
        currentBy: ['desc', 'durSec', 'srcPath', 'id'],
        keepSeen: true,
        /* ★ ACCUMULATE_NEW（2026-10-11）：同 TikTok —— 内页滚动累积本轮新行
           （否则进一条切一条，滚动再多也只有 1~2 行）。只在详情页生效。 */
        accumulateNew: true,
      },
      /* ★ P2 接口累积索引（数据驱动）：拦哪些接口、从哪取列表、按哪个字段当 id ——
         全在这里。执行者是**通用**注入器 injected/clipforge-api-index.js（不含站点名），
         配置由 ISOLATED 侧 postMessage 递过去。换接口名/字段名只改这段 JSON。 */
      hook: {
        url: '/aweme/v1|v2/web/.*',
        listPaths: ['aweme_list', 'preload_awemes', 'aweme_detail', 'aweme',
                    'data.aweme_list', 'data.preload_awemes', 'data.aweme_detail'],
        idField: 'aweme_id',
        global: '__cfDYIndex',
        max: 500,
        needle: '"aweme_id"',
        minLen: 200,
        seed: { elementId: '__UNIVERSAL_DATA_FOR_REHYDRATION__', scopePath: '__DEFAULT_SCOPE__' },
      },
    },
  },
      {
        /* ★ 新增平台（2026-10-12，用户：「做进去」）：Instagram（含 **Stories 快拍**）。
           ★ 必须放在 facebook **之前**：facebook 的 match 也含 instagram.com，
             而 ruleFor 取**首个命中** → 放前面才能让 IG 走自己的规则（完全不动 facebook 行为）。
           技术路线照竞品 Video Downloader Web v1.0.7 的 js/instaStory.js（已核实）：
             IG 的快拍/Reels 是 **MSE/blob 播放**（嗅探拿不到直链），
             但 <video> 元素上挂着 React fiber，里面有 implementations[].data.{hdSrc,sdSrc}。
             竞品硬编码了 6 条兜底路径；我们用引擎的**有界深搜**（deepUrlKeys + urlRe），
             键名/正则/深度/上限全在这份数据里。 */
        id: 'instagram',
        match: 'instagram\\.com',
        strategy: 'page-json',
        params: {
          /* 内页判定：快拍 / Reels / 帖子 / IGTV */
          detail: { path: ['/stories/', '/reels/', '/p/', '/tv/'], minLen: 1 },
          /* active：从 <video> 的 fiber 里**深搜**直链（竞品的 hdSrc/sdSrc 键名） */
          active: {
            pathIdRe: '^/reels/([^/?#]+)',
            titlePrefix: 'Instagram Reel',
            sources: [{
              from: 'fiber',
              containerSelector: 'video',
              /* 竞品只认这两个键（implementations[].data.hdSrc / sdSrc）——
                 保持窄口径，避免把头像/贴纸等 cdninstagram 资源当成视频。 */
              deepUrlKeys: ['hdSrc', 'sdSrc'],
              urlRe: '^https?://[^"\\s]*(cdninstagram|fbcdn)',
              maxDepth: 14,
              maxUrls: 8,
              maxHops: 30,
              playingOnly: true,
            }],
            videoSelector: 'video',
          },
          /* 与项目 §5 一致：竖向 feed（快拍）收敛为当前这一条 */
          panel: { mode: 'single', notDetail: 'single', currentBy: ['id', 'desc', 'durSec', 'srcPath'] },
          /* 站点装饰资源不进媒体列表 */
          sniffBlock: ['instagram\\.com/static', 'instagram\\.com/rsrc', '\\.js(\\?|$)', '\\.css(\\?|$)'],
          filenamePrefix: 'instagram',
          hintZh: '来自 Instagram 页面数据（{n} 档）',
          hintEn: 'From the Instagram page data ({n} option(s))',
          /* 引导文案（数据化）：详情页给空串 = 不覆盖真实失败原因 */
          emptyHint: { detail: '', other: 'Open a story, reel or post to see download options.' },
        },
      },
      {
        id: 'facebook',
    match: '(facebook\\.com|fb\\.watch|instagram\\.com)',
    strategy: 'inline-dash',
    params: {
      needles: ['dash_manifests'],
      filenamePrefix: 'facebook',
      patchHeaders: 'page',
      hintZh: '来自 Facebook 页面内联的 DASH 清单（{n} 档）· on-demand 直链',
      hintEn: 'From the DASH manifest embedded in the Facebook page ({n} option(s))',
      /* ══════════════════════════════════════════════════════════════════
         ★ Facebook 全数据化（2026-10-11）：把 platforms/facebook.js 的四段 JS 搬成数据。
         执行者是引擎里**不含站点名**的通用解释器：
           active.sources[].from='video' → DATA_ACTIVE_FN 的视频源（挑正在播/面积最大的）
           panel.mode='pickByDuration'   → dataPanelFilter 的按时长选行
           panel.needsActivePath         → needsActiveOf 的探针门控
           titleClean                    → dataTitleClean 的文本清洗 DSL
         ══════════════════════════════════════════════════════════════════ */
      /* 探针：挑"当前视频"（正在播的 → 视口内面积最大的），带回时长与**原始标题文本** */
      active: {
        sources: [
          {
            from: 'video',
            minSize: 80,
            titleClosest: '[role="article"]',
            titleParentFallback: true,
          },
        ],
        videoSelector: 'video',
      },
      /* 探针门控 + 选行：只对竖向视频流页（Reels / Watch / 单视频页）跑探针；
         选行 = 时长 ±0.6s 从**分支前原始池**里挑，按 type 排名 + 档位数加权，同分取更晚入库的 */
      panel: {
        mode: 'pickByDuration',
        needsActivePath: '/(reel|watch|videos?|share/[vr])|^/?$',
        needsActivePathFlags: 'i',
        needsActiveHost: '(facebook\\.com|fb\\.watch)',
        needsActiveHostFlags: 'i',
        durTolSec: 1.5,
        requireTiers: true,
        usePool: true,
        tiersWeight: 10,
        rankByType: { http_playlist: 3, m3u8_playlist: 2, mpd_playlist: 2, page_feed: 0, _default: 1 },
        usePageThumb: true, // 当前播放器 poster 随探针绑定到视频；历史行保留原封面。
        /* 媒体标题为空、或是站点占位标题 "(1) Facebook" 时，用探针带来的 caption */
        titleFallback: { whenEmpty: true, whenRe: '^(?:\\(\\d+\\)\\s*)?Facebook$' },
      },
      /* 标题清洗 DSL（与 injected/facebook-api-index.js 的同名实现同口径；
         两处一致性由测试台 test-fb-title-clean.mjs 用 14 例 × 两侧机械校验） */
      titleClean: {
        segSep: '·',
        maxLen: 120,
        stripPrefix: ['^关注\\s*', '^已关注\\s*', '^原声\\s*'],
        /* 作者名在同一段里连排两次 → 折叠（只对第 0 段做；不要用 \\b，对缅甸文等非 ASCII 字母不成立） */
        dedupFirstSeg: '^(.{2,60}?)\\s+\\1$',
        stripSuffix: ['\\s*(展开|收起|查看更多|See more|See less)\\s*$'],
        stripAny: ['隐藏(翻译|字幕)'],
        dropAny: ['\\d{1,2}:\\d{2}(\\s*/\\s*\\d{1,2}:\\d{2})?'],
        metaDrop: [
          '\\d+\\s*(分钟|小時|小时|天|周|週|个月|個月|年)前(\\s*\\d+\\s*(分钟|小時|小时|天|周|週|个月|個月|年))?',
          '分享了帖子\\d*',
          '分享对象[：:]\\s*(公开|公開|朋友|所有人|只限我)',
          '分享對象[：:]\\s*(公開|朋友|所有人|只限我)',
        ],
        dropSegEq: ['关注', '原声'],
        metaOnly: '^(推荐帖子|推薦帖子|已赞助|已贊助|Sponsored|约|大約|分享|分享了帖子\\d*|分享对象[：:].*|分享對象[：:].*)$',
      },
    },
},

      /* ---------- B 站 ----------
         直接用页面已取好的 __playinfo__.data.durl（单文件 mp4 + backup_url 备用 CDN），
         比调 wbi 接口自己算签名省事得多。登录态下 1080P60/4K 走 dash（音视频分轨）。*/
      {
        "id": "bilibili",
        "match": "bilibili\\.com/video/",
        "strategy": "page-json",
        "params": {
          "elementId": "__playinfo__",
          "globalNames": [
            "__playinfo__"
          ],
          "rootPath": "data",
          "listParts": {
            "global": "__INITIAL_STATE__",
            "path": "videoData|pages",
            "pageField": "page",
            "nameField": "part"
          },
          "durationIn": "ms",
          "durationField": "timelength",
          "idFromUrl": "/video/(BV[0-9A-Za-z]+)",
          "idField": "",
          "titleField": "title",
          "thumbPath": "pic|__INITIAL_STATE__.videoData.pic",
          "videoField": "durl",
          "dash": {
            "videoPath": "dash.video",
            "audioPath": "dash.audio",
            "urlPath": "baseUrl",
            "heightPath": "height",
            "widthPath": "width",
            "bwPath": "bandwidth",
            "codecPath": "codecs",
            "fpsPath": "frameRate",
            "qnPath": "id"
          },
          "tiers": [
            {
              "from": "durl",
              "per": true,
              "urlPath": "url",
              "labelMode": "mb",
              "labelPath": "size",
              "sizePath": "size",
              "note": "nowm"
            },
            {
              "from": "durl",
              "per": true,
              "urlPath": "backup_url",
              "labelMode": "mb",
              "labelPath": "size",
              "sizePath": "size",
              "note": "backup"
            }
          ],
          "mirrorIndex": 0,
          "sort": [
            "wm-last",
            "h264-first",
            "height-desc"
          ],
          "panel": {
            "mode": "pickByDuration",
            "needsActivePath": "/video/",
            "durTolSec": 1.5,
            "requireTiers": true,
            "usePool": true,
            "keepSeen": true,
            "requireCurrent": true,
            "usePageThumb": true,
            "activeThumbFirst": true,
            "relatedThumbs": true,
            "types": [
              "http_playlist"
            ],
            "tiersWeight": 10,
            "rankByType": {
              "http_playlist": 3,
              "m3u8_playlist": 2,
              "mpd_playlist": 2,
              "page_feed": 0,
              "_default": 1
            }
          },
          "filenamePrefix": "bilibili",
          "patchHeaders": "page",
          "hintZh": "来自 B 站页面数据（{n} 档）· 登录后高画质为 DASH 分轨",
          "hintEn": "From the Bilibili page data ({n} option(s))",
          "detail": {
            "path": [
              "/video/(BV[0-9A-Za-z]+)"
            ],
            "minLen": 10
          },
          "active": {
            "sources": [
              {
                "from": "urlPath",
                "re": "/video/(BV[0-9A-Za-z]+)"
              },
              {
                "from": "video",
                "minSize": 80,
                "thumbPath": "__INITIAL_STATE__.videoData.pic",
                "thumbIdPath": "__INITIAL_STATE__.videoData.bvid",
                "thumbMapPath": "__INITIAL_STATE__.related"
              }
            ],
            "videoSelector": ".bpx-player-video-wrap video, video.bpx-player-video-element"
          }
        }
      },
      {
        id: 'vimeo',
        match: 'vimeo\\.com',
        strategy: 'page-global-config',
        params: {
          globalNames: ['playerConfig'],
          progressivePath: 'request.files.progressive',      // 单文件 mp4，带声音，最优先
          hlsCdnPath: 'request.files.hls.cdns',
          hlsDefaultCdnPath: 'request.files.hls.default_cdn',
          titlePath: 'video.title',
          durationPath: 'video.duration',
          idFromUrl: 'vimeo\\.com/(?:video/)?(\\d{6,})',
          /* 新版 Vimeo 的播放器全局已移除；VideoObject.thumbnailUrl 是当前页面的真实封面。
             页面级 JSON-LD 由通用封面探针读取，避免用站点 logo 的 og:image。 */
          coverProbe: {
            jsonLdType: 'VideoObject',
            jsonLdPath: 'thumbnailUrl',
          },
          configEndpoint: 'https://player.vimeo.com/video/{id}/config',
          filenamePrefix: 'vimeo',
          hintZh: '来自 Vimeo 播放配置（{n} 档）· 单文件 mp4 自带声音',
          hintEn: 'From the Vimeo player config ({n} option(s)) · mp4 includes audio',
        },
      },

      /* ---------- Reddit（v.redd.it）----------
         strategy = page-global-config，两个特殊点：
         ① 匿名 .json 要先预热拿 loid cookie（yt-dlp reddit.py:295 同款 GET /svc/shreddit/<slug>）
            → preFetch：先打副作用请求，再取主配置。
         ② reddit_video.hls_url 是单个 URL 字符串（不是 vimeo 那种 cdn 名→URL 映射）
            → hlsDefaultCdnPath 直接指向它，引擎支持「def 本身是绝对 URL」。
         master 解析复用 Vimeo 那套（实测页内 fetch CORS 放行：3 档 CMAF_*.m3u8）。 */
      {
        id: 'reddit',
        match: 'reddit\\.com/(?:[^/?#]+/[^/?#]+/)?comments/\\w+',
        strategy: 'page-global-config',
        params: {
          idFromUrl: '((?:(?:r|user)\\/[^/]+\\/)?comments\\/\\w+/[\\w-]+)',
          configEndpoint: 'https://www.reddit.com/{id}/.json?raw_json=1',
          subsFrom: ['https://v.redd.it/{seg0}/wh_ben_en.vtt'],   /* ③：yt-dlp 权威兜底模式；{seg0}=首档 URL 路径段 */
          preFetch: ['https://www.reddit.com/svc/shreddit/{id}?seeker-session=false&render-mode=partial'],
          globalNames: ['__cf_no_player_global__'],
          progressivePath: 'request.files.progressive',
          hlsCdnPath: '0.data.children.0.data.secure_media.reddit_video',
          hlsDefaultCdnPath: '0.data.children.0.data.secure_media.reddit_video.hls_url',
          titlePath: '0.data.children.0.data.title',
          durationPath: '0.data.children.0.data.secure_media.reddit_video.duration',
          filenamePrefix: 'reddit',
          hintZh: '来自 Reddit 页面数据（{n} 档）',
          hintEn: 'From the Reddit page data ({n} option(s))',
        },
      },
      {
        id: 'x',
        /* ⚠️ match 由 ruleFor 用**完整 URL** 测（new RegExp(match,'i').test(url)）→
           必须写成**子串式**（同 vimeo\.com / douyin\.com）；写成 ^x\.com 会永不匹配。 */
        match: '(x|twitter)\\.com',
        strategy: 'page-json',
        params: {
          /* ★ 新增平台（2026-10-12，用户：「加 x.com 平台」）：
             X 的视频数据**只在 GraphQL 响应里**（页面没有 RENDER_DATA / og:video 可用）→
             走"接口累积索引 → feed 通路"，与抖音同一套路。 */
          apiIndex: { global: '__cfXIndex', idRe: '/status/(\\d{6,})' },
          hook: {
            url: '/graphql/',
            /* TweetDetail 走前两条；其余接口（HomeTimeline/UserTweets/SearchTimeline）层级不同
               → deepFind 做有界深度搜索，按 deepRequire 只收"含视频的推文"。 */
            listPaths: ['data.tweetResult.result.legacy', 'data.tweetResult.result.tweet.legacy'],
            deepFind: true,
            deepRequire: 'extended_entities',
            idField: 'id_str',
            global: '__cfXIndex',
            max: 300,
            needle: '"video_info"',
            minLen: 300,
          },
          detail: { path: ['/status/(\\d{6,})'], minLen: 6 },
          titleField: 'full_text',
          idField: 'id_str',
          /* 档位 = video_info.variants[]（对象数组 → urlField 取 url，labelPath 取码率当标签） */
          /* ★ 粒度（2026-10-12）：from 直接指到 **variants 数组** + per:true →
             **每个 variant 一档**（bitrate 当标签 → 0.8/2.2/10.4Mbps）。
             原来 from='extended_entities.media' 时，一个 node 的 urlPath 解析出的是
             variants **数组** → 只会出 1 档（3 个 URL 挤成 url+alts）✗ */
          feedTiers: [
            { from: 'extended_entities.media.0.video_info.variants', per: true,
              urlPath: 'url', labelPath: 'bitrate', labelMode: 'urlMinWH', note: 'mp4' },
          ],
          feedDurationIn: 'ms',
          feedDurationPath: 'extended_entities.media.0.video_info.duration_millis',
          feedThumbPath: 'extended_entities.media.0.media_url_https',
          feedIdPath: 'id_str',
          /* ★ X **没有站点规则行**（数据只在 GraphQL 响应里）→ 当前推文必须由 feed 通路列出，
             否则会被"跳过当前页视频"的逻辑吃掉（离线夹具实测 n=0）。 */
          feedSkipCurrent: false,
          /* 时间线与详情页都跟随可见播放器；blob 播放按时长匹配媒体池。 */
          active: { sources: [{ from: 'video', titleClosest: 'article' }], videoSelector: 'video' },
          panel: {
            mode: 'pickByDuration',
            needsActivePath: '/',
            requireCurrent: true,
            keepSeen: true,
            usePageThumb: true,
            titleFallback: { whenEmpty: true, whenRe: '^(?:Home|首页|主页|主頁)\\s*/\\s*(?:X|Twitter)$' },
          },
          /* 站点能力表：把这些装饰资源从嗅探结果里剔掉（视频本体在 video.twimg.com，不拦） */
          sniffBlock: ['abs.twimg.com', 'profile_images', 'pbs.twimg.com/media', '\\.svg', 'emoji'],
          filenamePrefix: 'x',
          patchHeaders: 'page',
          hintZh: '来自 X 接口数据（{n} 档）· 已按码率排序',
          hintEn: 'From the X API ({n} option(s))',
          /* 引导文案（数据化）：详情页给空串 = 不覆盖真实失败原因 */
          emptyHint: { detail: '', other: 'Play a video in the timeline or open its post to see download options.' },
        },
      },


    ],
  };

  /* ---------------- 规范化序列化（签名用，键排序保证两端一致） ---------------- */
  function stableStringify(x) {
    if (x === null || typeof x !== 'object') return JSON.stringify(x);
    if (Array.isArray(x)) return '[' + x.map(stableStringify).join(',') + ']';
    const keys = Object.keys(x).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(x[k])).join(',') + '}';
  }
  const toHex = (buf) => {
    const b = new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < b.length; i++) s += ('0' + b[i].toString(16)).slice(-2);
    return s;
  };
  async function hmacHex(text) {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey('raw', enc.encode(RULES_HMAC_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return toHex(await crypto.subtle.sign('HMAC', key, enc.encode(text)));
  }
  function bytesEq(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
    let d = 0;
    for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return d === 0;
  }
  /** 校验一份远程/缓存文件：签名必须匹配 payload 的规范化串 */
  async function verifyRulesFile(file) {
    try {
      if (!file || typeof file !== 'object' || !file.payload || typeof file.sig !== 'string') return null;
      const want = await hmacHex(stableStringify(file.payload));
      if (!bytesEq(want, file.sig)) return null;
      const p = file.payload;
      if (typeof p.version !== 'number' || !Array.isArray(p.sites)) return null;
      return p;
    } catch { return null; }
  }

  const store = (patch) => { try { return chrome.storage.local.set(patch); } catch { return Promise.resolve(); } };
  const loadLocal = (key) => new Promise((res) => {
    try { chrome.storage.local.get(key, (o) => res(o && o[key])); } catch { res(null); }
  });

  /* ---------------- 取规则：远程(有效) → 缓存(有效) → 内置 ----------------
     ★ 2026-10-30 去掉了 `cf_rules_url` 覆盖能力。
       原来可以用 chrome.storage.local.cf_rules_url 把规则源指向**任意 URL**，
       等于留了一个「谁拿到扩展就能把取数源换成自己的」的入口 ——
       配合硬编码的 HMAC 密钥（客户端可读、可自行签名），风险不小。
       现在 URL 写死，要换域名必须改代码重新打包。
       ★ 同时**不在界面上放任何开关**：站点规则热更新是实现细节，
         普通用户不知道那是什么，在设置里摆选项只会让人困惑，
         而且「默认开还是关」的责任会落到用户身上。这个取舍该由我们做。 */
  async function loadSiteRules(force) {
    const url = RULES_URL;
    if (!url) return DEFAULT_RULES;      // 彻底断网时走这里（把上面常量置空即可）

    const cached = await loadLocal(CACHE_KEY);
    const cachedPayload = cached ? await verifyRulesFile(cached) : null;   // 缓存也验签，防篡改
    const fresh = cached && cached.fetchedAt && (Date.now() - cached.fetchedAt < CACHE_TTL_MS);
    if (cachedPayload && fresh && !force) return cachedPayload;

    try {
      const r = await fetch(url + (url.indexOf('?') < 0 ? '?t=' : '&t=') + Date.now(), { cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP' + r.status);
      const file = await r.json();
      const payload = await verifyRulesFile(file);
      if (!payload) { console.warn('[cf] 远程规则验签失败，回退缓存/内置'); return cachedPayload || DEFAULT_RULES; }
      if (cachedPayload && payload.version < cachedPayload.version) return cachedPayload;   // 防回滚
      await store({ [CACHE_KEY]: { payload, sig: file.sig, fetchedAt: Date.now(), url } });
      /* ★ RELOAD_APPLIES_NOW（2026-10-11）：拿到**已验签**的新规则后**立刻更新内存规则**。
         原来只在 force 时更新，而设置页刷新走的是 loadSiteRules()（不带 force）→
         storage 已是新版本、_rulesCache 仍是旧的 → renderRules 读内存 → **版本号显示不变**
         （用户截图：扩展 v1.0.227 但 Rules version 显示 v20）。
         防回滚判断已在前一行，这里无条件更新是安全的。 */
      try { _rulesCache = mergeRules(DEFAULT_RULES, payload); _rulesAt = Date.now(); } catch (e) {}
      return payload;
    } catch (e) {
      console.warn('[cf] 远程规则拉取失败：' + (e && e.message));
      return cachedPayload || DEFAULT_RULES;
    }
  }

  /* ---------------- 按页面 URL 找规则 ----------------
     ★ 不阻塞：内存/缓存/内置同步给出，远端刷新在后台静默做。
       （早先版本在这里 await 远端 fetch，UI 首次打开会多等一次网络往返。）

     ★ 内置与远程**按 id 合并**（远程优先），而不是二选一：
       远程只维护自己关心的站点，我新增的站点（douyin）不会因为
       远端 payload 里没有就被整体顶掉。 */
  let _rulesCache = null;
  let _rulesAt = 0;            // 内存规则最近一次建立/刷新时间（自动刷新节流用）
  let _rulesChecking = false;  // 后台检查中（防并发）
  function mergeRules(base, remote) {
    if (!remote || !Array.isArray(remote.sites) || !remote.sites.length) return base;
    if (!base || !Array.isArray(base.sites)) return remote;
    const byId = new Map();
    for (const s of base.sites) byId.set(s.id, s);         // 内置先入
    for (const s of remote.sites) byId.set(s.id, s);       // 远程覆盖同名
    return { version: remote.version, updated: remote.updated, sites: [...byId.values()] };
  }
  /* ★ [5t8] 引擎级站点增强表（在 merge 之后统一补上）
     为什么不能只改 DEFAULT_RULES：mergeRules 里远程规则**按 id 覆盖**同名内置规则
     （byId.set 后置远程）。实测远程 https://rules.facailo.xyz/site-rules.json
     version 8 就带 tiktok 条目，其 params 里没有 apiIndex、tiers 只有 3 条 ——
     只改内置会被整条盖掉，表现为「改了没效果」。
     放在这里由引擎在选出规则后统一补，内置/远程一律生效
     （与 tiers 里 labelMode 的处理思路一致）。
     远程规则日后若自带同名字段，这里**不重复注入**（存在即跳过）。 */
  const ENGINE_AUG = {
    /* ★ SNIFF_BLOCK（P1′／S3 站点能力表，2026-10-10）：站点 UI 装饰资源特征。
       为什么也放这里（不只放 DEFAULT_RULES）：`mergeRules` 是「远程按 id **整条覆盖**内置」，
       而线上 rules.facailo.xyz 的同名站点条目**不带这个新键** → 只改内置会被整条盖掉、
       表现为「改了没效果」（apiIndex / mirrorSkip 就是这么踩的，见本函数下方注释）。
       这里统一补上：**远程带了就用远程**（远程可改，符合 S3），远程没带才用内置。
       共享过滤函数（面板 isSiteAsset）只读规则数据，代码里不再出现站点特征字符串。 */
    tiktok: {
      sniffBlock: ['webapp[-_]?(desktop|main)', 'playback\\d*\\.mp4'],
      // SPA 接口累积索引（见 injected/tiktok-api-index.js 的说明）
      /* ★ titlePrefix：见 DEFAULT_RULES 同名键 —— 内置回填也要带，否则线上同名条目覆盖后会丢 */
      apiIndex: { global: '__cfTTIndex', idRe: '/video/(\\d{6,})', titlePrefix: 'TikTok' },
      /* ★ [5t9] 镜像跳过：TikTok 的 PlayAddr.UrlList 里 v16-webapp-prime 实测恒 403
         （Akamai Access Denied），而 v19-webapp-prime 同一条能 200。
         mirrorIndex=0 会撞上 v16 → 下载 0 字节。竞品 simpdown 正是靠排除这个主机解决的。 */
      mirrorSkip: ['v16-webapp-prime'],
      // 接口 itemStruct 的 video.PlayAddrStruct{Width,Height,UrlList}
      // （远程 tiers 里只有 video.playAddr / video.downloadAddr，接口形态缺这一条）
      tiers: [
        { from: 'video', per: false, urlPath: 'PlayAddrStruct.UrlList', labelPath: 'PlayAddrStruct', sizePath: 'PlayAddrStruct.DataSize', labelMode: 'minWH', codecPath: 'codecType', note: 'nowm' },
      ],
    },
    /* 抖音：站点装饰资源（原来是硬编码在共享面板里的 SITE_UI_RE）。 */
    instagram: {
      active: { pathIdRe: '^/reels/([^/?#]+)', titlePrefix: 'Instagram Reel' },
      panel: { currentBy: ['id', 'desc', 'durSec', 'srcPath'] },
    },
    douyin: {
      sniffBlock: ['douyin-pc-web', 'uuu_\\d+\\.mp4', 'effecttos', 'ies\\.fe\\.effect'],
    },
    /* ★ bilibili：封面路径（2026-10-11 方案 A）。**必须放这里** ——
       实测线上 v19 的 bilibili 条目会整条覆盖内置（mergeRules 远程优先），
       只改 DEFAULT_RULES 的话 thumbPath 会被冲掉、表现为"改了没效果"
       （引擎侧还有 og:image 兜底双保险）。 */
    bilibili: {
      thumbPath: 'pic|__INITIAL_STATE__.videoData.pic',
    },
  };
  function augmentRule(r) {
    if (!r || !r.id) return r;
    const a = ENGINE_AUG[r.id];
    if (!a) return r;
    const params = Object.assign({}, r.params || {});
    if (a.active && typeof a.active === 'object') {
      params.active = Object.assign({}, params.active || {});
      for (const [key, value] of Object.entries(a.active)) {
        if (params.active[key] == null || params.active[key] === '') params.active[key] = value;
      }
    }
    if (a.panel && typeof a.panel === 'object') {
      params.panel = Object.assign({}, params.panel || {});
      for (const [key, value] of Object.entries(a.panel)) {
        if (params.panel[key] == null || params.panel[key] === '') params.panel[key] = value;
      }
    }
    if (a.apiIndex && !params.apiIndex) params.apiIndex = a.apiIndex;
    /* ★ titlePrefix 回填（2026-10-11）：远程同名条目的 apiIndex 是**整块**覆盖的，
       线上旧版本有 apiIndex 却没有 titlePrefix → 只改内置会丢（同 sniffBlock/thumbPath 的坑）。 */
    if (a.apiIndex && a.apiIndex.titlePrefix && params.apiIndex && !params.apiIndex.titlePrefix) params.apiIndex.titlePrefix = a.apiIndex.titlePrefix;
    /* P1′：站点能力表 —— 远程没带 sniffBlock 时用内置（带了就用远程） */
    if (Array.isArray(a.sniffBlock) && a.sniffBlock.length && !Array.isArray(params.sniffBlock)) params.sniffBlock = a.sniffBlock;
    /* 方案 A：封面路径同样"远程带了就用远程，没带才用内置" */
    if (typeof a.thumbPath === 'string' && a.thumbPath && !params.thumbPath) params.thumbPath = a.thumbPath;
    if (Array.isArray(a.mirrorSkip) && !Array.isArray(params.mirrorSkip)) params.mirrorSkip = a.mirrorSkip;
    if (Array.isArray(a.tiers) && a.tiers.length) {
      const list = Array.isArray(params.tiers) ? params.tiers.slice() : [];
      const seenK = new Set(list.map((t) => String((t && t.from) || '') + '|' + String((t && t.urlPath) || '')));
      for (const t of a.tiers) {
        const k = String(t.from) + '|' + String(t.urlPath);
        if (!seenK.has(k)) { list.push(t); seenK.add(k); }
      }
      params.tiers = list;
    }
    return Object.assign({}, r, { params });
  }
  function ruleFor(url, rules) {
    const rs = (rules || _rulesCache || DEFAULT_RULES).sites || [];
    for (const r of rs) {
      if (!['youtube', 'tiktok', 'twitch', 'facebook', 'instagram', 'x', 'vimeo', 'reddit', 'douyin', 'bilibili'].includes(r.id)) continue;
      try { if (new RegExp(r.match, 'i').test(String(url || ''))) return augmentRule(r); } catch {}
    }
    return null;
  }
  async function siteRuleFor(url) {
    let rules = _rulesCache;
    if (!rules) {
      const cached = await loadLocal(CACHE_KEY);
      const base = (cached && await verifyRulesFile(cached)) || DEFAULT_RULES;
      rules = mergeRules(DEFAULT_RULES, base);
      _rulesCache = rules;
      _rulesAt = Date.now();
    }
    /* ★ RULES_AUTO_REFRESH（2026-10-11，用户：「不自动更新数据么」）：
       原来后台刷新只在**首次调用**时做一次，之后（TTL 内）再也不看远端 →
       面板长期开着就一直用旧规则，必须手动点 Refresh。
       现在每 60s 允许一次后台检查；真正的网络请求仍由 storage 的 TTL（30min）把关，
       拉到新版本时 loadSiteRules 会同步更新 _rulesCache → **下一 tick 自动生效，无需手动刷新**。 */
    if (!_rulesChecking && Date.now() - _rulesAt > 60000) {
      _rulesChecking = true;
      loadSiteRules(false).then((r) => {
        if (r) { const m = mergeRules(DEFAULT_RULES, r); if (m.version >= ((_rulesCache && _rulesCache.version) || 0)) _rulesCache = m; }
      }).catch(() => {}).finally(() => { _rulesChecking = false; _rulesAt = Date.now(); });
    }
    const _cur = _rulesCache || rules;
    return { rule: ruleFor(url, _cur), rules: _cur };
  }

  /* ---------------- 页面内取数（在 MAIN world 执行） ----------------
     这是整套逻辑的核心：从页面 SSR JSON / 全局变量里按规则路径挖出各档直链。
     参数全部由远程规则提供，站点改版只改 JSON。

     apiIndex（可选，第 13 个参数）：SPA 站点的「接口累积索引」配置
       { global: '__cfTTIndex', idRe: '/video/(\\d{6,})' }
     页面侧的 injected/tiktok-api-index.js 把列表接口返回的 itemStruct 按
       视频 id 累积索引到 window[global]；这里按 location 里的视频号查表，
       拿到**当前 URL 对应**的那条当 root。详见该文件头部注释。 */
  function extractInPage(wantId, elementId, globalNames, rootPath, tiers,
                        mirrorIndex, titleField, videoField, idField, dash, rewriteRules, rootPaths,
                        apiIndex, mirrorSkip, durationIn, listParts, durationField, thumbPath) {
  try {
    const get = (o, pth) => {
      if (!o || !pth) return undefined;
      let cur = o;
      const parts = String(pth).split('.');
      for (let i = 0; i < parts.length; i++) {
        if (cur == null) return undefined;
        // 支持 a.0.b 这种数组下标
        cur = cur[parts[i]];
      }
      return cur;
    };
    // string | {UrlList:[]} | {urlList:[]} | {url_list:[]} | {Url} | {src}
//         | [ {src}, {src}, ... ] | 纯字符串数组
// ★ 抖音的 playAddr 是 **数组里装 {src:"https://…"} 对象**（实测 2026-11）：
//     "playAddr":[{"src":"https://v26-web.douyinvod.com/…?mime_type=video_mp4"}]
//   原实现只认 UrlList/urlList/Url/纯数组，纯数组分支虽然命中，
//   但返回的是**对象本身**而不是 URL 字符串 → 后面 applyRewrite 做 split、
//   seen[] 做 key、最终 push 进 items 的都不是合法 URL → 面板一个档都出不来。
//   这里统一把元素「取字符串」，兼容 {src} / {url} / {Url} / 裸字符串。
    const oneUrl = (e) => {
      if (!e) return '';
      if (typeof e === 'string') return e.trim();
      if (typeof e === 'object') {
        const s = e.src || e.url || e.Url || e.URL || e.uri || e.Uri;
        return typeof s === 'string' ? s.trim() : '';
      }
      return '';
    };
    /* ★ [5t9] 从多镜像 URL 列表里挑一条（通用能力）。
       背景（2026-10 实测，对照竞品 simpdown tiktok-tgibadpjpfhjopooondnpfp）：
         TikTok 的 PlayAddr.UrlList 是**多 CDN 冗余数组**，实测同一档位三条：
           [0] v16-webapp-prime.us.tiktok.com → HTTP 403（Akamai Access Denied）
           [1] v19-webapp-prime.us.tiktok.com → HTTP 200 ✔
           [2] www.tiktok.com                 → HTTP 403
         而 mirrorIndex=0 恰好取到被封的 v16 → worker 侧 fetched_bytes_count=0、
         chrome.downloads 为空、面板永远 Preparing… 0%。
         竞品解法就是一行：
           urlList.filter(m => !m.includes('v16-webapp-prime'))[0]
         这里做成通用参数 mirrorSkip：给一组**主机子串**，先剔除再按 mirrorIndex 取；
         若全被剔除则回退原列表（宁可给一条可能失败的，也不要一条都不给）。
         规则侧只需配 mirrorSkip: ['v16-webapp-prime']。 */
    const pickFromList = (list) => {
      if (!Array.isArray(list) || !list.length) return '';
      let pool = list;
      if (Array.isArray(mirrorSkip) && mirrorSkip.length) {
        const keep = list.filter((u) => !mirrorSkip.some((p) => String(u).indexOf(p) >= 0));
        if (keep.length) pool = keep;
      }
      const i = Math.min(Math.max(mirrorIndex || 0, 0), pool.length - 1);
      return pool[i] || pool[0];
    };
    const pickUrl = (x) => {
      if (!x) return '';
      if (typeof x === 'string') return x.trim();
      // 抖音/部分站点：数组里装对象
      if (Array.isArray(x)) {
        const list = x.map(oneUrl).filter(Boolean);
        return pickFromList(list);
      }
      if (typeof x === 'object') {
        const l = x.UrlList || x.urlList || x.url_list || (x.Url ? [x.Url] : (x.src ? [x.src] : null));
        if (Array.isArray(l) && l.length) {
          const list = l.map(oneUrl).filter(Boolean);
          return pickFromList(list);
        }
      }
      return '';
    };
    // 竖屏视频 Height 是长边（如 1080x1920），标「p」必须取短边
    const px = (w, h) => {
      w = Number(w) || 0; h = Number(h) || 0;
      return (w && h) ? Math.min(w, h) : (h || w || 0);
    };
    const applyRewrite = (u) => {
      let out = u;
      for (const r of (rewriteRules || [])) {
        if (r && r.from && r.to) out = out.split(r.from).join(r.to);
      }
      return out;
    };

    // 候选根路径：rootPaths 优先（多候选），否则用单个 rootPath
    const rootCandidates = (Array.isArray(rootPaths) && rootPaths.length) ? rootPaths : [rootPath];
    const pickRoot = (obj) => {
      if (!obj || typeof obj !== 'object') return null;
      for (const rp of rootCandidates) {
        let cur = obj;
        const segs = String(rp || '').split('|');
        for (let i = 0; i < segs.length && cur != null; i++) cur = cur[segs[i]];
        if (cur && typeof cur === 'object') {
          // 必须看起来像一条媒体（候选路径可能直接落在 video 节点上）
          /* ★ DASH_COUNTS_AS_MEDIA：判定「这个节点是不是一条媒体」时，**DASH 清单也算**。
             原来只看 videoField / idField / titleField 三个字段，
             而现代 B 站的 __playinfo__.data **既没有 durl 也没有 title**
             （标题在 __INITIAL_STATE__、直链只在 dash 里），三个条件全不成立
             → pickRoot 返回 null → 面板报「页面里没取到数据」。
             实测数据（BV1GJ411x7h7）：
               data 键 = [from,result,message,quality,format,timelength,accept_*,dash,support_formats,…]
               durl = undefined    dash.video = 6 条（baseUrl/backupUrl/bandwidth/codecs/width/height…）
             有 DASH 清单的节点必然是媒体节点，所以把它也纳入判定。 */
          const _dv = dash ? get(cur, dash.videoPath || 'dash.video') : null;
          const _da = dash ? get(cur, dash.audioPath || 'dash.audio') : null;
          if (cur[videoField] || (idField && cur[idField]) || (titleField && cur[titleField])
              || (Array.isArray(_dv) && _dv.length) || (Array.isArray(_da) && _da.length)) return cur;
        }
      }
      return null;
    };

    // 取根对象：先读 DOM 里的 JSON script 标签，再退回页面全局变量
    let root = null;

    /* ★ [5t8] API 累积索引**优先**（TikTok 这类 SPA 站点）
       为什么必须放在 SSR 之前：TikTok 站内切换视频时 SSR 数据**不更新**（实测
       __DEFAULT_SCOPE__['webapp.video-detail'].itemInfo.itemStruct.id 在导航后
       仍是上一个视频；<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__"> 的
       textContent 长度 233753 → 233753 逐字节没变）。若先读 SSR，就会一直解析到
       **第一个**视频的直链 —— 用户看到的现象就是「页内点其它视频探测不到」。
       而页面侧的 tiktok-api-index.js 会把列表接口（related/explore item_list）
       返回的 itemStruct 按视频 id 累积索引，被点开的视频必然在其中，于是这里
       按 location 里的视频号就能拿到**当前 URL 对应**的那条。
       索引未命中时（例如直链打开一个不在任何列表里的视频）落回 SSR 逻辑。 */
    if (apiIndex && apiIndex.global) {
      try {
        const idx = window[apiIndex.global];
        if (idx && typeof idx === 'object') {
          const um = new RegExp(apiIndex.idRe || '/(\\d{6,})').exec(String(location.href));
          const vid = um ? um[1] : '';
          const it = vid ? idx[vid] : null;
          if (it && typeof it === 'object') root = it;
        }
      } catch {}
    }
    // ★ 抖音的 <script id="RENDER_DATA"> 内容是 **URL-encoded 的**（%7B%22app%22…），
    //   不是纯 JSON 字符串。要按「URL 解码 → JSON 字符串 → 对象」两步还原。
    //   （实测踩过：直接 JSON.parse 报 Unexpected token '%'）
    const parseMaybe = (raw) => {
      // ★ 循环解包：URL 编码 → JSON 字符串 → 对象，可能套一层也可能套两层
      //   （实测线上抖音以 %7B%22app%22… 开头，解码后有时还是 '"{\"loaderData\"…"'）
      let v = raw;
      for (let i = 0; i < 4; i++) {
        if (typeof v !== 'string') break;
        const before = v;
        const t = v.trim();
        if (/%[0-9a-fA-F]{2}/.test(t) && !t.startsWith('{')) {
          try { v = decodeURIComponent(v); } catch { break; }
        }
        if (typeof v === 'string' && (v.trim().startsWith('{') || v.trim().startsWith('['))) {
          try { v = JSON.parse(v); } catch { break; }
        }
        if (v === before) break;              // 无进展则停，避免死循环
      }
      return v;
    };
    try {
      const el = document.getElementById(elementId);
      // ★ 必须 `!root &&`：pickRoot 未命中会返回 null，直接赋值会把上面
      //   API 索引拿到的 root 冲掉（SPA 场景下 SSR 恰好是陈旧/取不到的）。
      if (!root && el && el.textContent) root = pickRoot(parseMaybe(el.textContent));
    } catch {}
    if (!root) {
      for (let g = 0; g < (globalNames || []).length && !root; g++) {
        try {
          const gw = parseMaybe(window[globalNames[g]]);
          if (gw && typeof gw === 'object') root = pickRoot(gw);
        } catch {}
      }
    }
    if (!root && Array.isArray(rootPaths)) {
      // 最后一招：直接在整棵树里找第一个像媒体的节点
      try {
        const el = document.getElementById(elementId);
        const src = el ? parseMaybe(el.textContent) : null;
        if (src && typeof src === 'object') {
          const seen = new Set();
          const walk = (o, d) => {
            if (root || d > 9 || !o || typeof o !== 'object' || seen.has(o) || seen.size > 60000) return;
            seen.add(o);
            if ((idField && o[idField]) || (o[videoField] && o[titleField])) { root = o; return; }
            for (const k of Object.keys(o)) walk(o[k], d + 1);
          };
          walk(src, 0);
        }
      } catch {}
    }
    if (!root) return null;
    // idField 为空串 = 该数据源不带视频号，跳过串片校验
    if (wantId && idField && String(root[idField]) !== String(wantId)) return null;

    const v = root[videoField] || {};
    const out = [], seen = {};
    /* ★ [5t10] alts：同一条目的备用镜像 URL 列表。
       为什么需要：B站 的 PCDN 会**按请求轮换主机**，实测同一条 dash 轨
         · xy***.mcdn.bilivideo.cn:8082        → HTTP 206 ✔
         · b-***.edge.mountaintoys.cn:4483     → HTTP 403 ✘
       轮换结果不可预测，写死跳过表没用。做法是把 baseUrl + backupUrl 全部
       带出去，由 UI 在开下前用一次 Range 请求探活挑出能用的那条
       （见 clipforge-v3-ui.js 的 pickLiveUrl）。 */
    const push = (url, label, codec, note, audioUrl, alts, audioAlts, sizeBytes, videoBw, audioBw, height, width) => {
      if (!url) return;
      const u = applyRewrite(url);
      if (seen[u]) return;
      seen[u] = 1;
      const norm = (arr, excl) => (Array.isArray(arr) ? arr : [])
        .map((x) => applyRewrite(oneUrl(x)))
        .filter((x) => x && x !== excl && !seen[x]);
      const clean = norm(alts, u);
      const cleanA = norm(audioAlts, audioUrl);
      const item = { url: u, label: label || '', codec: codec || '', note: note || '', audio: audioUrl || '', size: Number(sizeBytes) || 0 };
      if (Number(videoBw) > 0) item.bw = Number(videoBw);
      if (Number(audioBw) > 0) item.audioBw = Number(audioBw);
      if (Number(height) > 0) item.h = Number(height);
      if (Number(width) > 0) item.w = Number(width);
      if (clean.length) item.alts = clean;
      if (cleanA.length) item.audioAlts = cleanA;
      out.push(item);
    };

    /* ---- DASH 分轨（B站登录态 1080P60/4K 只存在于 dash） ---- */
    if (dash) {
      const dv = get(root, dash.videoPath || 'dash.video');
      const da = get(root, dash.audioPath || 'dash.audio');
      const uPath = dash.urlPath || 'baseUrl';
      // 音频轨：按码率取最高的一条
      const audioRow = (Array.isArray(da) ? da.slice() : []).sort(
        (a, b) => (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0))[0];
      const audioUrl = audioRow ? pickUrl(get(audioRow, uPath)) : '';
      const audioBw = audioRow ? (Number(get(audioRow, dash.bwPath || 'bandwidth')) || 0) : 0;
      // ★ [5t10] 音轨同样带备用镜像（B站 音轨也会落在 403 的 PCDN 上）
      const audioBp = audioRow ? (get(audioRow, 'backupUrl') || get(audioRow, 'backup_url')) : null;
      const audioAltRaw = audioRow
        ? [].concat(get(audioRow, uPath) || [], Array.isArray(audioBp) ? audioBp : (audioBp ? [audioBp] : []))
        : [];
      (Array.isArray(dv) ? dv : []).forEach((row) => {
        if (!row) return;
        const u = pickUrl(get(row, uPath));
        if (!u) return;
        // ★ [5t10] 收集本条的备用镜像（baseUrl + backupUrl 全带上）
        const bp = get(row, 'backupUrl') || get(row, 'backup_url');
        const altRaw = [].concat(get(row, uPath) || [], Array.isArray(bp) ? bp : (bp ? [bp] : []));
        const h = Number(row[dash.heightPath || 'height']) || 0;
        const w = Number(row[dash.widthPath || 'width']) || 0;
        const bw = Number(row[dash.bwPath || 'bandwidth']) || 0;
        const codec = String(row[dash.codecPath || 'codecs'] || '');
        const fps = String(row[dash.fpsPath || 'frameRate'] || '');
        const qn = Number(row[dash.qnPath || 'id']) || 0;
        // B站 qn → 人话画质名
        const qnName = { 120:'4K', 116:'1080P60', 112:'1080P+', 80:'1080P',
                          74:'720P60', 64:'720P', 32:'480P', 16:'360P' }[qn] || '';
        let fpsTxt = '';
        try { const f = Math.round(parseFloat(fps)); if (f > 30) fpsTxt = f; } catch {}
        const lbl = (qnName ? qnName + ' · ' : '') + (w && h ? (w + 'x' + h) : '') +
                    (fpsTxt ? '@' + fpsTxt : '') + (bw ? ' · ' + (bw / 1e6).toFixed(2) + 'Mbps' : '');
        // DASH bandwidth is an estimate, never a content length. Preserve both tracks
        // separately so the UI can estimate the merged MP4 without truncating downloads.
        push(u, lbl, codec, 'dash', audioUrl, altRaw, audioAltRaw, 0, bw, audioBw, h, w);
      });
    }

    /* ---- 普通档位 ---- */
    (tiers || []).forEach((tier) => {
      if (!tier) return;
      const src = get(root, tier.from);
      const rows = tier.per ? (Array.isArray(src) ? src : []) : [src];
      rows.forEach((row) => {
        if (!row) return;
        const base = tier.per ? row : v;
        const rawU = get(base, tier.urlPath);
        const u = pickUrl(rawU);
        if (!u) return;
        // ★ [5t10] 数组型 urlPath（TikTok PlayAddr.UrlList 等）把其余镜像带上备选
        const altRaw = Array.isArray(rawU) ? rawU
          : (rawU && typeof rawU === 'object'
            ? (rawU.UrlList || rawU.urlList || rawU.url_list || [])
            : []);
        let label = '';
        if (tier.labelMode === 'minWH') {
          const pa = get(base, tier.labelPath) || {};
          // ★ 竖屏视频的 min 恒等于**短边宽度**，而 TikTok 各档位宽度相同
          //   （实测 bitrateInfo 5 档全是 576×1024）→ 标签全算成 "576p"，
          //   用户看到下拉框里 5 个一模一样的项 = 「只显示一种清晰度」。
          //   竖屏时改用档位名里的 p 值：GearName("normal_540_0")、
          //   PlayAddr.UrlKey("..._h264_540p_2240963")，能拿到 540p/720p/1080p。
          //   横屏不动（各档高度不同，minWH 本身有区分度）。
          //   为什么改引擎不改规则：远程 rules.facailo.xyz 按 id 覆盖同名站点规则
          //   （mergeRules 里 byId.set 后置远程），只改内置 DEFAULT_RULES 会被盖掉；
          //   引擎逻辑对内置/远程一律生效。
          /* WH_CASE_TOLERANT：TikTok 给 Width/Height，抖音给 width/height ——
             两种都要认，否则标签恒为空（实测抖音 n=24 但 firstLabels 全 ""）。 */
          let short = px(pa.Width || pa.width, pa.Height || pa.height);
          if (Number(pa.Height) > Number(pa.Width)) {
            const g = tier.gearPath ? String(get(base, tier.gearPath) || '')
                                    : String(get(base, 'GearName') || '');
            const m = g.match(/(\d{3,4})\s*p/i)
              || String(get(base, (tier.labelPath ? tier.labelPath + '.' : '') + 'UrlKey') || '')
                   .match(/(\d{3,4})\s*p/i);
            if (m) { label = m[1] + 'p'; short = 0; }
          }
          // px 对 undefined 得到 0，必须兜底，否则会显示 "0p"
          label = label || (short ? short + 'p' : '');
        } else if (tier.labelMode === 'rootMinWH') {
          label = px(v.width, v.height) + 'p';
        } else if (tier.labelMode === 'rowMinWH') {
          // 本行自己的宽高（抖音 bitRateList 各档分辨率不同），没有就退回 video 节点。
          const W = Number(base.width || v.width) || 0;
          const H = Number(base.height || v.height) || 0;
          const hw = px(W, H);
          // ★ px 在**只有一边**时会退化成返回那一边（`return (h || w || 0)`）。
          //   抖音 bitRateList 里确实存在只给 height 的档（实测某视频某档
          //   width 缺失、height≈1900），于是标签变成 "1900p" —— 那不是清晰度，
          //   是把画面高度当成了档位。宽度缺失/离谱时改用档位名兜底：
          //   抖音的 gearName 首段数字就是清晰度（1080_1_1 → 1080、
          //   normal_720_0 → 720、adapt_lowest_1440_1 → 1440）。
          let g = '';
          if (!W || !H || hw > 2160) {
            const gn = String(get(base, tier.gearPath || 'gearName') || '');
            const m = gn.match(/(\d{3,4})(?!\d)/);
            if (m) g = m[1] + 'p';
          }
          label = g || (hw ? hw + 'p' : '');
        } else if (tier.labelMode === 'bw') {
          const bw = Number(get(base, tier.labelPath || tier.bwPath || 'bitrate')) || 0;
          label = bw ? (bw >= 1e6 ? (bw / 1e6).toFixed(1) + 'Mbps' : Math.round(bw / 1000) + 'k') : '';
        } else if (tier.labelMode === 'mb') {
          const sz = Number(get(base, tier.labelPath)) || 0;
          label = sz ? (sz / 1048576).toFixed(1) + 'MB' : '';
        } else if (tier.labelPath) {
          label = String(get(base, tier.labelPath) || '');
        }
                const sz = Number(get(base, tier.sizePath)) || 0;   /* sizePath：档位体积字段（抖音 data_size / B站 durl.size） */
        push(u, label, String(get(base, tier.codecPath) || ''), tier.note || '', '', altRaw, null, sz);
      });
    });

    /* EMPTY_WHY_DIAG：items 为空时把中间态带回去 ——
       站点规则「匹配了但取不到数据」时报的是一句笼统的话，
       查不到是哪一步没命中（root 没找到？dash 没配？tiers 全是空？）。
       只在 items 为空时附加 _why，正常路径不受影响。 */
        /* listParts：多分P/多集展开（B站 __INITIAL_STATE__.videoData.pages）→ parts:[{url,label}]
       面板拿它做「一键全下」（批量逐项入队）。取不到/单集时为 null，不影响正常路径。 */
    const _parts = (() => {
      if (!listParts || !listParts.global) return null;
      try {
        let cur = window[listParts.global];
        for (const seg of String(listParts.path || '').split('|')) { if (cur == null) break; cur = cur[seg]; }
        if (!Array.isArray(cur) || cur.length < 2) return null;
        const base = location.origin + location.pathname;
        const out2 = [];
        for (const r of cur) {
          const pg = Number((r || {})[listParts.pageField]) || 0;
          if (!pg) continue;
          out2.push({ url: base + '?p=' + pg, label: String((r || {})[listParts.nameField] || ('P' + pg)) });
        }
        return out2.length > 1 ? out2 : null;
      } catch { return null; }
    })();
    const _why = out.length ? null : {
      wantId: String(wantId || ''), idField: String(idField),
      vKeys: Object.keys(v).slice(0, 12),
      rootKeys: Object.keys(root).slice(0, 14),
      hasDashCfg: !!dash,
      dashVideo: dash ? (() => { try { const x = get(root, dash.videoPath || 'dash.video'); return Array.isArray(x) ? x.length : typeof x; } catch (e) { return 'ERR'; } })() : null,
      dashAudio: dash ? (() => { try { const x = get(root, dash.audioPath || 'dash.audio'); return Array.isArray(x) ? x.length : typeof x; } catch (e) { return 'ERR'; } })() : null,
      firstDashRow: dash ? (() => { try { const x = get(root, dash.videoPath || 'dash.video'); const r0 = Array.isArray(x) ? x[0] : null; return r0 ? Object.keys(r0).slice(0, 12) : null; } catch (e) { return 'ERR'; } })() : null,
      tiersLen: (tiers || []).length,
      tierFroms: (tiers || []).map((t) => t && t.from).slice(0, 6),
      vidUrl: String((v && (v.baseUrl || v.playAddr)) || '').slice(0, 60),
    };
    return {
      id: String(root.id || root.aweme_id || ''),
      desc: String(get(root, titleField) || ''),
      /* ★ THUMB_PATH（2026-10-11 用户选方案 A）：封面。规则声明 params.thumbPath（`|` 多候选），
         先相对 root、再相对 window 取值；**无论有没有 thumbPath 都兜底 og:image** ——
         bilibili 实测封面只在那里（__playinfo__.data 无封面字段），
         而且内置参数可能被线上同名规则整条覆盖（mergeRules 远程优先）→ 只有这层兜底能救回来。 */
      thumb: (() => {
        const og = () => { try { const m = document.querySelector('meta[property="og:image"]'); return m && m.content ? String(m.content).trim() : ''; } catch (e) { return ''; } };
        const tp = String(thumbPath || '').trim();
        if (!tp) return og();
        for (const cand of tp.split('|')) {
          const c = String(cand || '').trim();
          if (!c) continue;
          try { const a = get(root, c); if (typeof a === 'string' && a.trim()) return a.trim(); } catch (e) {}
          try { const b = get(window, c); if (typeof b === 'string' && b.trim()) return b.trim(); } catch (e) {}
        }
        return og();
      })(),
      /* DURATION_UNIT：统一返回**秒**。各站 API 单位不一致 ——
         TikTok 给秒、抖音给毫秒、Facebook 的 MPD 解析给秒，
         原来原样透出、面板又写死 /1000 → TikTok/Facebook 的时长恒 0，
         进而 bw×duration 算不出体积（用户报「TikTok 不显示大小」）。
         规则可声明 durationIn: "ms" 来换算；默认按秒。 */
      duration: (() => {
        const _d = Number(get(v, durationField || 'duration') || get(root, durationField || 'duration')) || 0;   /* durationField：B站时长在 timelength（毫秒），写死 duration 会恒 0 */
        return String(durationIn || "") === "ms" ? Math.round(_d / 1000) : Math.round(_d);   /* DURATIONIN_PARAM_FIX：原来写的是 P.durationIn，而 P 在本文件里没有定义 → ReferenceError → 整个 extractInPage 抛错 → 所有 page-json 规则返回 0 条（bilibili / douyin 实测全中招）。改成真参数。 */
      })(),
      items: out, parts: _parts, _why: _why,
    };
  /* EXTRACT_TRY_WRAP：把任何异常变成可诊断的返回值。
     为什么：executeScript 里函数抛错时 result 是 undefined，
     上层只能看到 null → 显示成一句笼统的「页面里没取到数据」。 */
  } catch (__e) {
    return { items: [], _why: { thrown: String((__e && __e.message) || __e).slice(0, 220) } };
  }
  }

  /* ================= inline-dash 策略（Facebook / Instagram） =================
     在页面的内联 <script> 里找 DASH 清单并解析成档位。
     与 page-json 的区别：page-json 读的是「一个元素/全局变量 + 路径」，
     而 Facebook 把 MPD 塞在一大坨 handlePayload JSON 里，没有稳定的元素 id，
     只能按特征串扫。

     返回 { items:[{url, audio, label, size, alts}], title, duration, why }。 */
  function __extractInlineDash(opts) {
    const o = opts || {};
    const needles = o.needles || ['dash_manifests'];
    const maxScripts = Number(o.maxScripts) || 400;

    /* ① 找含特征串的 script，并按需要把 JSON 片段抠出来 */
    function grabManifestXml() {
      const scripts = document.querySelectorAll('script');
      let scanned = 0;
      for (const sc of scripts) {
        if (scanned++ > maxScripts) break;
        const t = sc.textContent || '';
        if (t.length < 300) continue;
        if (!needles.some((n) => t.indexOf(n) >= 0)) continue;

        /* 直接当成 JSON 解析最稳：Facebook 的 payload 本身就是 JSON。
           先试整体 parse；失败再退化成「按括号配平抠 dash_manifests 数组」。 */
        const tryParseWhole = () => {
          try {
            const j = JSON.parse(t);
            return deepFindManifest(j);
          } catch (e) { return ''; }
        };
        const deepFindManifest = (node, depth) => {
          if (!node || (depth || 0) > 40) return '';
          if (Array.isArray(node)) {
            for (const x of node) { const r = deepFindManifest(x, (depth || 0) + 1); if (r) return r; }
            return '';
          }
          if (typeof node !== 'object') return '';
          /* dash_manifests: [{ manifest_xml, failure_reason }] */
          if (Array.isArray(node.dash_manifests)) {
            for (const m of node.dash_manifests) {
              if (m && typeof m.manifest_xml === 'string' && m.manifest_xml.length > 200) return m.manifest_xml;
            }
          }
          for (const k of Object.keys(node)) { const r = deepFindManifest(node[k], (depth || 0) + 1); if (r) return r; }
          return '';
        };

        let xml = tryParseWhole();
        if (xml) return xml;

        /* 退化路径：按括号配平抠出 dash_manifests 数组再 parse */
        const key = '"dash_manifests"';
        const at = t.indexOf(key);
        if (at < 0) continue;
        const lb = t.indexOf('[', at);
        if (lb < 0) continue;
        let dep = 0, end = -1;
        for (let i = lb; i < t.length && i < lb + 400000; i++) {
          const c = t[i];
          if (c === '[') dep++;
          else if (c === ']') { dep--; if (dep === 0) { end = i + 1; break; } }
        }
        if (end < 0) continue;
        try {
          const arr = JSON.parse(t.slice(lb, end));
          for (const m of arr) if (m && typeof m.manifest_xml === 'string' && m.manifest_xml.length > 200) return m.manifest_xml;
        } catch (e) { /* 换下一个 script */ }
      }
      return '';
    }

    const xml = grabManifestXml();
    if (!xml) return { items: [], why: 'no_mpd' };

    /* ② 解析 MPD */
    let doc;
    try { doc = new DOMParser().parseFromString(xml, 'text/xml'); } catch (e) { return { items: [], why: 'mpd_parse' }; }
    if (!doc || doc.getElementsByTagName('parsererror').length) return { items: [], why: 'mpd_parse' };

    const durTxt = (doc.documentElement && doc.documentElement.getAttribute('mediaPresentationDuration')) || '';
    const dur = (() => {
      const m = /PT(?:([\d.]+)H)?(?:([\d.]+)M)?(?:([\d.]+)S)?/.exec(durTxt);
      if (!m) return 0;
      return (+(m[1] || 0)) * 3600 + (+(m[2] || 0)) * 60 + (+(m[3] || 0));
    })();

    const vids = [], auds = [];
    for (const as of doc.getElementsByTagName('AdaptationSet')) {
      const ct = String(as.getAttribute('contentType') || '').toLowerCase();
      for (const rep of as.getElementsByTagName('Representation')) {
        const bu = rep.getElementsByTagName('BaseURL')[0];
        const url = bu ? String(bu.textContent || '').trim() : '';
        if (!/^https?:/i.test(url)) continue;
        const mime = String(rep.getAttribute('mimeType') || '');
        const bw = Number(rep.getAttribute('bandwidth')) || 0;
        const w = Number(rep.getAttribute('width')) || 0;
        const h = Number(rep.getAttribute('height')) || 0;
        const ql = String(rep.getAttribute('FBQualityLabel') || '');
        const isAudio = ct === 'audio' || /^audio\//i.test(mime);
        const isVideo = ct === 'video' || /^video\//i.test(mime);
        if (isAudio) auds.push({ url, bw });
        else if (isVideo) vids.push({ url, bw, w, h, ql, mime });
      }
    }
    if (!vids.length && !auds.length) return { items: [], why: 'mpd_no_rep' };

    /* 音轨：取码率最高的一条（分轨站点要跟每个视频档配对） */
    auds.sort((a, b) => b.bw - a.bw);
    const bestAudio = auds[0] ? auds[0].url : '';

    /* 视频：按高度降序；同高度按码率降序，去掉重复档 */
    vids.sort((a, b) => (b.h - a.h) || (b.bw - a.bw));
    const seen = new Set();
    const items = [];
    for (const v of vids) {
      const label = (v.ql && /\d/.test(v.ql)) ? v.ql : (v.h ? v.h + 'p' : (v.bw ? Math.round(v.bw / 1000) + 'k' : 'Original'));
      const key = label + '|' + v.url.split('?')[0].slice(-40);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({
        url: v.url,
        audio: bestAudio || '',
        label,
        quality: v.h || null,
        size: (v.bw && dur) ? Math.round((v.bw / 8) * dur) : 0,
      });
    }

    /* ★ THUMB_OG_FALLBACK（2026-10-11，用户：「facebook 也没有缩略图」）：
       inline-dash 策略原来**没有 og:image 兜底**（page-json 的 extractInPage 与
       page-global-config 的 extractPageConfig 都有）→ 只有 Facebook 面板行恒无封面。
       这里补上，与另两个策略同口径（面板 makeThumb 还有 normThumb 提升到 https）。 */
    const _ogThumb = (() => { try { const m = document.querySelector('meta[property="og:image"]'); return m && m.content ? String(m.content) : ''; } catch (e) { return ''; } })();
    return {
      items,
      duration: dur,
      title: (document.title || '').replace(/\s*\|\s*Facebook\s*$/i, '').trim().slice(0, 120),
      thumb: _ogThumb,
      why: items.length ? '' : 'mpd_no_item',
    };
  }

  /* ================= page-global-config 策略（Vimeo 等） =================
     ★ 移植自 ext-ytt（popup.js vimeoItems L816 / vimeoFormats L829 /
       vimeoPageConfig L848），它踩过的两个坑一并带过来：
       ① Vimeo 的裸 /config 常返回 403；页面播放器请求带查询参数，且播放器数值 ID
         可能与公开页面 ID 不同。先读 window.playerConfig，再从页面资源时序中找同源、
         同路径结构的查询 URL，在 MAIN world 重放。
       ② 参考竞品 VDH 的 vimeo_untrusted.js：播放器配置可能晚于详情页 DOM 出现；
         取不到时返回可诊断的空结果而非报错。
     数据优先级：progressive（单文件 mp4，自带声音）→ 否则 HLS 主清单。 */
  async function extractPageConfig(globalNames, progressivePath, hlsCdnPath,
                                   hlsDefaultCdnPath, titlePath, configEndpoint, mirrorIndex, preFetch, durationPath, durationFromVariant, thumbPath) {
    const get = (o, pth) => {
      if (!o || !pth) return undefined;
      let cur = o;
      for (const seg of String(pth).split('.')) { if (cur == null) return undefined; cur = cur[seg]; }
      return cur;
    };

    // ① 页面里的播放器配置
    let cfg = null;
    for (const n of (globalNames && globalNames.length ? globalNames : ['playerConfig'])) {
      const v = window[n];
      if (v && typeof v === 'object') { cfg = v; break; }
    }

    // ② 没有就走 /config 端点（此刻在页面上下文 fetch，Origin=vimeo.com，可避开 403）
    let _fetchNote = '';
    if (!cfg && configEndpoint) {
      try {
        /* preFetch：先打副作用请求（Reddit 预热拿 loid cookie），再取主配置 */
        for (const u of (preFetch || [])) { try { await fetch(u, { cache: 'no-store', credentials: 'include' }); } catch { /* 预热失败忽略 */ } }
        /* CORS 凭证回退（④ Bluesky 实测）：ACAO:* 公共 API 在 credentials:'include' 下被浏览器拒绝（需 Allow-Credentials+显式 origin）。
           先 include（Reddit loid cookie 路径），网络层失败再 omit 重试；状态记进 _fetchNote 供 why 诊断。 */
        let r = null;
        const configCandidates = [];
        try {
          const endpoint = new URL(configEndpoint, location.href);
          const seen = new Set();
          const entries = performance.getEntriesByType('resource') || [];
          for (let i = entries.length - 1; i >= 0 && configCandidates.length < 3; i--) {
            const entry = entries[i];
            if (Number(entry && entry.responseStatus) >= 400) continue;
            let candidate;
            try { candidate = new URL(entry && entry.name || ""); } catch { continue; }
            if (candidate.origin !== endpoint.origin || !candidate.search) continue;
            const expectedPath = endpoint.pathname.split('/');
            const candidatePath = candidate.pathname.split('/');
            if (candidatePath.length !== expectedPath.length) continue;
            let pathShapeMatches = true, numericIdDifferences = 0;
            for (let j = 0; j < expectedPath.length; j++) {
              if (candidatePath[j] === expectedPath[j]) continue;
              if (/^\d+$/.test(candidatePath[j]) && /^\d+$/.test(expectedPath[j])) { numericIdDifferences++; continue; }
              pathShapeMatches = false; break;
            }
            if (!pathShapeMatches || numericIdDifferences > 1) continue;
            if (!seen.has(candidate.href)) { seen.add(candidate.href); configCandidates.push(candidate.href); }
          }
          if (!seen.has(configEndpoint)) configCandidates.push(configEndpoint);
        } catch { configCandidates.push(configEndpoint); }
        for (let i = 0; i < configCandidates.length && !cfg; i++) {
          try {
            r = await fetch(configCandidates[i], { cache: 'no-store', credentials: 'include' });
            _fetchNote = 'include:' + (r && r.status);
          } catch (e) {
            _fetchNote = 'include-THROW:' + String(e && e.message || e).slice(0, 40);
            try { r = await fetch(configCandidates[i], { cache: 'no-store', credentials: 'omit' }); _fetchNote += ' omit:' + (r && r.status); }
            catch (e2) { _fetchNote += ' omit-THROW:' + String(e2 && e2.message || e2).slice(0, 40); r = null; }
          }
          if (r && r.ok) { try { cfg = await r.json(); } catch { _fetchNote += " invalid-json"; } }
        }
      } catch { /* 端点不可用就按空处理，交给上层显示说明 */ }
    }
    if (!cfg) return { id: '', desc: '', duration: 0, items: [], why: 'no playerConfig' + (_fetchNote ? ' [' + _fetchNote + ']' : '') };

    /* ★ [5t17] DRM 前置判定（零成本）。
       Vimeo 对**部分视频**启用 Apple FairPlay：变体清单里带
         #EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://drm",
           KEYFORMAT="com.apple.streamingkeydelivery"
       FairPlay 是内核级 DRM，Chromium 没有对应 CDM，任何扩展都拿不到明文 ——
       下载会停在开头（实测 76979871 停在 2MB，无进展也无报错）。
       playerConfig 里的 `files.hls_cenc` **只在 DRM 视频上出现**
       （实测：76979871 有；22439234 / 1084537 没有），
       用它做前置判定，直接给出可读原因，别让用户对着 0% 干等。
       注意：非 DRM 的 Vimeo 视频（HLS 与 progressive 两条路）都正常可下。 */
    const files0 = (cfg.request && cfg.request.files) || {};
    if (files0.hls_cenc) {
      return { id: '', desc: '', duration: 0, items: [], why: 'drm' };
    }

    let _dur = Number(get(cfg, durationPath || '')) || 0;   /* durationFromVariant 时被变体 EXTINF 求和回填（④） */   /* HLS 变体 size 估算用 */
    const out = [];
    // progressive：单文件 mp4（自带声音，最省事）
    // ★ 2026-10 修：Vimeo 的 progressive[] 里 `url` **是对象不是字符串**，
    //   形如 {avc_url, avc_hls, av1_url, ...}（实测 player.vimeo.com/video/76979871：
    //   __playinfo__/playerConfig 的 request.files.progressive[i].url 是对象）。
    //   原实现直接 `if (!p || !p.url) return;` 然后 `url: p.url` →
    //   把整个对象塞进 {__serde_tag:'url', __serde_val:{...}} →
    //   SW 侧 Te() 执行 `new URL(对象)` 抛错 → 下载静默失败，
    //   面板卡 Downloading 0%、worker 零诊断。
    //   修：优先取 mp4 直链字段，逐个回退；取不到字符串就跳过这一条。
    const firstStr = (o, keys) => {
      for (const k of keys) {
        const v = o ? o[k] : undefined;
        if (typeof v === 'string' && v) return v;
      }
      return '';
    };
    const prog = get(cfg, progressivePath || 'request.files.progressive');
    (Array.isArray(prog) ? prog : []).forEach((p) => {
      if (!p) return;
      // p.url 可能是字符串，也可能��� {avc_url:…} 对象
      const realUrl = firstStr(p.url, ['mp4', 'avc', 'avc_url', 'url'])
                    || firstStr(p, ['url', 'avc_url', 'mp4', 'avc']);
      if (!realUrl || !/^https?:\/\//i.test(realUrl)) return;
      const label = p.height ? p.height + 'p' : (p.quality ? String(p.quality) + 'p' : '');
      out.push({
        url: realUrl, label, codec: 'h264', note: 'progressive',
        size: Number(p.size || p.filesize) || 0, audio: '',
      });
    });

    // ③ 没有 progressive 就退回 HLS
    /* ★ [5t12] master playlist 必须**再解析一层**。
       实测 Vimeo(player.vimeo.com/video/76979871)：
         · progressive[] 为空（Vimeo 已不再提供单文件 mp4）
         · cdns[default_cdn] 是对象 {url, avc_url, …}，url 指向 **master** playlist
         · master 正文只有 #EXT-X-MEDIA(AUDIO/SUBTITLES) + 4 条 #EXT-X-STREAM-INF，
           **没有 #EXTINF 分片**（实测 extinf=0、streamInf=4）
         把 master 直接交给 worker → m3u8 解析器找不到分片 →
         报 "Video Media Manifest does not contain video URLs"，面板永久 Preparing… 0%。
       做法：在页面上下文（Origin=vimeo.com，不会 403）fetch 一次 master，
         解析出各变体地址与独立音轨地址，产出**媒体清单级**的条目：
           url   = 最高带宽变体（并列出前若干档供用户选）
           audio = #EXT-X-MEDIA:TYPE=AUDIO 的 URI（相对地址按 master 解析成绝对）
         这样 worker 拿到的就是带分片的 playlist，与 TED 那条通路一致。 */
    if (!out.length && hlsCdnPath) {
      const cdns = get(cfg, hlsCdnPath);
      const def = get(cfg, hlsDefaultCdnPath);
      let raw = '';
      /* def / cdns 本身是绝对 URL 时直接用（Reddit：hlsDefaultCdnPath 直取 hls_url 字符串） */
      if (typeof def === 'string' && /^https?:\/\//i.test(def)) { raw = def; }
      else if (typeof cdns === 'string' && /^https?:\/\//i.test(cdns)) { raw = cdns; }
      else if (cdns && typeof cdns === 'object') {
        const entry = (def && cdns[def]) || cdns[Object.keys(cdns)[0]];
        raw = typeof entry === 'string' ? entry : ((entry && (entry.url || entry.avc_url)) || '');
      }
      let variants = [], audioUrl = '';
      if (raw) {
        try {
          /* ★ 不要带 credentials:'include'：实测 Vimeo 的 CDN 不带 CORS 凭证头，
             带 credentials 会直接 TypeError: Failed to fetch（CORS 拒绝），
             而不带 credentials 时同一 URL 返回 200 + 合法 #EXTM3U。
             这个 URL 自带 pathsig/hmac 签名，本来就不依赖 cookie。 */
          const mr = await fetch(raw);
          if (mr && mr.ok) {
            const txt = await mr.text();
            if (/^\s*#EXTM3U/.test(txt)) {
              const lines = txt.split(/\r?\n/);
              let bw = 0, hh = 0, pending = false;
              for (const ln of lines) {
                const t = ln.trim();
                if (!t) continue;
                if (t.indexOf('#EXT-X-STREAM-INF') === 0) {
                  const mb = /BANDWIDTH=(\d+)/.exec(t);
                  const mr2 = /RESOLUTION=\d+x(\d+)/.exec(t);
                  bw = mb ? Number(mb[1]) : 0;
                  hh = mr2 ? Number(mr2[1]) : 0;
                  pending = true;
                  continue;
                }
                if (t.indexOf('#EXT-X-MEDIA') === 0 && /TYPE=AUDIO/i.test(t)) {
                  const mu = /URI="([^"]+)"/.exec(t);
                  if (mu && !audioUrl) { try { audioUrl = new URL(mu[1], raw).href; } catch {} }
                  continue;
                }
                if (pending) {
                  if (t.charAt(0) !== '#') {
                    try { variants.push({ url: new URL(t, raw).href, bw: bw, h: hh }); } catch {}
                  }
                  pending = false;
                }
              }
            }
          }
        } catch { /* 取 master 失败 → 退回整条，让 worker 自己试 */ }
      }
              /* ★ durationFromVariant（④ Bluesky 实测）：record 没有 duration 字段时，
           取第一变体的媒体清单求 EXTINF 和 → _dur 回填 → 变体 size = bw×duration 才能算。
           video.bsky.app 对 bsky.app 页内 fetch 返回 ACAO:*（curl -I 实测 200 + Range 头）。 */
        if (!_dur && durationFromVariant && variants[0] && variants[0].uri) {
          try {
            const vr = await fetch(variants[0].uri, { cache: 'no-store' });
            if (vr.ok) {
              const vt = await vr.text();
              let sv = 0;
              for (const mmd of vt.matchAll(/#EXTINF:\s*([\d.]+)/g)) sv += Number(mmd[1]) || 0;
              if (sv > 0) _dur = sv;
            }
          } catch { /* 拿不到保持 0：无体积展示，不影响下载 */ }
        }
        if (variants.length) {
        variants.sort((a, b) => (b.h - a.h) || (b.bw - a.bw));
        for (const v of variants.slice(0, 4)) {
          out.push({
            url: v.url,
            label: v.h ? v.h + 'p' : (v.bw ? Math.round(v.bw / 1000) + 'k' : 'Auto'),
            codec: 'h264', note: 'hls', size: (v.bw && _dur) ? Math.round(v.bw / 8 * _dur) : 0, audio: audioUrl,
          });
        }
      } else if (raw) {
        out.push({ url: raw, label: 'Auto', codec: 'h264', note: 'hls', size: 0, audio: audioUrl });
      }
    }

    return {
      id: '',
      desc: String(get(cfg, titlePath || 'video.title') || ''),
      /* 兜底：og:image（同 __extractInPage，理由见其注释） */
      thumb: (() => {
        const og = () => { try { const m = document.querySelector('meta[property="og:image"]'); return m && m.content ? String(m.content).trim() : ''; } catch (e) { return ''; } };
        const tp = String(thumbPath || '').trim();
        if (!tp) return og();
        for (const cand of tp.split('|')) {
          const c = String(cand || '').trim();
          if (!c) continue;
          try { const a = get(cfg, c); if (typeof a === 'string' && a.trim()) return a.trim(); } catch (e) {}
          try { const b = get(globalThis, c); if (typeof b === 'string' && b.trim()) return b.trim(); } catch (e) {}
        }
        return og();
      })(),
      duration: _dur || 0,
      items: out,
    };
  }

  /* ---------------- 对外 API ----------------
     这份文件同时被三种方式加载：
       ① 页面 / 内容脚本的 <script src>  → 挂到 window.CF_RULES
       ② Service Worker（type:module）   → SW 内用 fetch+eval 加载（ES module 里
          不能有 export，否则当经典脚本加载时直接语法错误）
     所以统一挂 globalThis，SW 侧再从 globalThis 取。 */
  /* ★ titleClean 解释器（2026-10-11）：站点差异全在规则数据（params.titleClean）里，这里只是执行器。
     面板世界（引擎 content/clipforge-v3-ui.js 的 dataTitleClean）与注入世界共用**同一份数据**。
     ⚠️ 与引擎那份必须同口径 —— 由测试台 test-fb-title-clean.mjs 逐例对照。 */
  function dataTitleClean(raw, cfg) {
    if (!cfg) return '';
    try {
      const s0 = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
      if (!s0) return '';
      const re = (p, f) => { try { return new RegExp(p, f || ''); } catch (e) { return null; } };
      const stripMeta = (s) => {
        let t = String(s);
        for (const p of (cfg.metaDrop || [])) { const r = re(p, 'g'); if (r) t = t.replace(r, ' '); }
        return t.replace(/\s+/g, ' ').trim();
      };
      const cleanSeg = (seg, isFirst) => {
        let t = String(seg);
        for (const p of (cfg.stripPrefix || [])) { const r = re(p); if (r) t = t.replace(r, ''); }
        if (isFirst && cfg.dedupFirstSeg) { const r = re(cfg.dedupFirstSeg); if (r) t = t.replace(r, '$1'); }
        for (const p of (cfg.stripSuffix || [])) { const r = re(p, 'i'); if (r) t = t.replace(r, ''); }
        for (const p of (cfg.stripAny || [])) { const r = re(p, 'g'); if (r) t = t.replace(r, ''); }
        for (const p of (cfg.dropAny || [])) { const r = re(p, 'g'); if (r) t = t.replace(r, ' '); }
        return stripMeta(t);
      };
      const metaOnly = re(cfg.metaOnly);
      const sep = String(cfg.segSep || '·');
      const segs = s0.split(sep).map((s) => s.trim()).filter(Boolean)
        .map((s, i) => cleanSeg(s, i === 0))
        .filter((s) => s && !(cfg.dropSegEq || []).includes(s) && !(metaOnly && metaOnly.test(s)));
      const out = [];
      for (const s of segs) if (!out.length || out[out.length - 1] !== s) out.push(s);
      return out.join(' ' + sep + ' ').slice(0, Number(cfg.maxLen) || 120);
    } catch (e) { return ''; }
  }
  /** 按 URL 取该站的 titleClean 配置（异步：要等规则模块/远程规则就绪） */
  async function titleCleanFor(url) {
    try {
      const got = await siteRuleFor(url || '');
      const P = (got && got.rule && got.rule.params) || {};
      return P.titleClean || null;
    } catch (e) { return null; }
  }

  G.CF_RULES = {
    // 注：不再导出 RULES_URL_KEY —— 覆盖入口已移除
    RULES_URL, CACHE_KEY, DEFAULT_RULES,
    stableStringify, hmacHex, verifyRulesFile, loadSiteRules, ruleFor, siteRuleFor,
    // 注入函数本体，供 chrome.scripting.executeScript 调用（必须在 MAIN world 可用）
    __extractInPage: extractInPage,
    // page-global-config 策略（Vimeo）：读 window.playerConfig / 页面上下文取 /config
    __extractPageConfig: extractPageConfig,
    /* inline-dash 策略（Facebook / Instagram）：扫内联 script 找 DASH 清单 */
    __extractInlineDash: __extractInlineDash,
    /* ★ 标题清洗数据化（2026-10-11）：两个世界都用**同一份规则数据**清洗标题。
       facebook-api-index.js 用它替代原先"必须与面板同步改两处"的本地副本。 */
    __titleClean: dataTitleClean,
    titleCleanFor,
  };

  /* ══════════════════════════════════════════════════════════════════════
     ★ P2 HOOK_CFG_BRIDGE（2026-10-11，用户：「最极致的做到能远程发版」）
     把本页站点的 params.hook 递给 MAIN world 的通用注入器
     （injected/clipforge-api-index.js）。MAIN world **没有 chrome.***，拿不到规则；
     ISOLATED 这边有 —— window.postMessage 是两者之间唯一可靠通道
     （inline <script> 注入会被页面 CSP 拦）。
     配置来自远程规则 → 站点换接口名/字段名只改 JSON，注入器不用发版。
     ⚠️ 页面自己的 feed 请求比这里更早 → 通用注入器会先**有界缓存**候选响应，
        配置一到就回放（见该文件头部"配置到达前的竞态"）。
     在扩展页（sidebar/popup/settings）上**惰性**：location.href 是 chrome-extension://
     → siteRuleFor 无命中 → P.hook 为空 → 立即 return。 */
  try {
    const _cfSendHookCfg = async () => {
      try {
        const got = await siteRuleFor(location.href);
        const rule = got && got.rule;
        const P = (rule && rule.params) || {};
        if (!P.hook) return;
        window.postMessage({ __cfHookCfg: { id: (rule && rule.id) || '', hook: P.hook } }, '*');
      } catch (e) {}
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', _cfSendHookCfg, { once: true });
    else _cfSendHookCfg();
    /* 规则可能晚一步就绪 → 再补发两次（幂等，注入器只认最后一次） */
    setTimeout(_cfSendHookCfg, 1500);
    setTimeout(_cfSendHookCfg, 4000);
  } catch (e) {}
})();

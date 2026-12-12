# 查不到的 CD 编号：可查到信息的其它渠道调研

> 日期：2026-12-09 · 对象：`not_found.txt` 的 45 个编号 · **本次只做调研与记录，不改任何代码**
> 全部请求走本地 SOCKS 代理 `socks5h://127.0.0.1:1080`（Puppeteer 用 `--proxy-server=socks5://127.0.0.1:1080`）。
> 全程只读 HTTP/HTML，未启动 Electron、未运行 `npm run dev` / `verify:ui`、未读写任何真实加密配置，探测脚本与产物均在 `/tmp/cdprobe/`。

## 1. 为什么现有渠道查不到

当前真正以「目录号 / 条码」为关键词的只有 4 条路径（`src/main/orchestrator/index.ts:167-174` 的第一阶段文字源）：

| 渠道 | 关键词用法 | 源码 |
| --- | --- | --- |
| Discogs | `/database/search?catno=<目录号>&type=release` | `src/main/queries/discogs.ts:284` |
| eBay | `/buy/browse/v1/item_summary/search?q=<目录号>` | `src/main/queries/ebay.ts:76` |
| Kojima Rokuon | `https://kojimarokuon.com/search/?q=<目录号>` | `src/main/queries/llm-search-sources.ts:46-50` |
| CDJapan | `https://www.cdjapan.co.jp/searchuni?q=<目录号>` | `src/main/queries/llm-search-sources.ts:55-59` |

淘宝 / 闲鱼是**以封面图搜物**的第二阶段，不参与编号兜底；智能搜索的 2 个可勾选网页就是 Kojima + CDJapan，且要求 LLM Key + SOCKS 代理 + confidence ≥ 0.7（`src/main/queries/smart-search.ts:93-102`）。

本次实测到的三个结构性原因：

1. **CDJapan / Neowing 的搜索索引与商品库不一致（最关键）**。对 6 个代表编号（含 13 位 JAN）测 `https://www.cdjapan.co.jp/searchuni?q=...` 和 `https://www.neowing.co.jp/searchuni?q=...`，**全部返回 "Search Tips" 空结果页**，页面里只有 `/product/recent`、`/product/oricon` 两个导航链接；但同一编号直接访问 `/product/<目录号>` 却返回完整商品详情。停产 / 限量 / 绝版盘仍保留商品页，只是不再进入搜索索引 —— 这正好命中 CD 卖家的存量盘。
2. **13 位 JAN 被当成目录号**。批量输入只做 `normalizeCatalogNumber`（大写、去空格、字母数字间补 `-`），不会改写 13 位数字，于是 JAN 被塞进 `catno=` / `q=`（`src/shared/utils.ts:5-8`、`src/main/orchestrator/index.ts:301-303`）。Discogs 其实有 `/database/search?barcode=`，但当时只在手机扫码 / LAN 条码解析链里使用（`src/main/queries/discogs.ts:329-401`、`src/main/barcode/resolver.ts`），不参与批量搜索；该能力已随手机端功能移除（2026-12-12），此处记录的是调研时的状态。
3. **这批编号以日本市场独占盘为主**：タワーレコード限定 SACD（TWSA / WQC* / 0302753BC）、MARQUEE / コジマ録音的进口盘与古典盘、Sony/avex/Universal 的 SHM-SACD。Discogs / eBay 的海外数据覆盖薄，而信息集中在日本零售站与图书馆书目里。

## 2. 结论：推荐渠道（按优先级）

### A1. CDJapan / Neowing 按目录号直达商品页 ⭐ 最推荐

- **URL 模板**：`https://www.cdjapan.co.jp/product/<目录号>`、`https://www.neowing.co.jp/product/<目录号>`
- **命中**：CDJapan 13/45、Neowing 14/45、**并集 14/45**（唯一 Neowing 独占：`AVCL-84153`）；90 次请求无 429，纯 HTTP 即可，无需 Puppeteer / API Key。
- **可拿到的字段**：
  - CDJapan：`og:title`（英文名 + 艺人 + 介质）、`og:image` 封面、`og:description`、`name=keywords`（含日文名）、`div.prod-spec` 里的 `Catalog No.` / `JAN/ISBN` / `Product Type` / `Number of Discs` / `Credits` / `Release Date` / 日元价格 / 日文商品说明。
  - Neowing（CDJapan 的日文姐妹站，字段更全）：`og:title` 日文名、`og:image` 封面、`商品番号`、`JAN/ISBN`、`メディア`、`販売`（厂牌）、`アーティスト/キャスト`、`発売日`、`価格`（如 2970 円）、`商品説明`。
- **实例**：`MAR-223629` → `https://www.cdjapan.co.jp/product/MAR-223629` = *Don't Count on Us! [Limited Release] / BEAT LOVE ORACLE vs Hardscore*，JAN `4524505348864`；Neowing 同编号给出日文名「ドント・カウント・オン・アス! [500枚限定盤]」、発売日 2022/02/25、販売 ラッツパック・レコード(株)。
- **与现有架构的契合点**：`llm-search-sources.ts:55-59` 已把 `^https://www\.cdjapan\.co\.jp/product/[A-Za-z0-9_-]+$` 列为商品详情白名单，且 `llm/detail.ts` 已有「抓详情页 + LLM 补全」链路；直达 URL 相当于绕过搜索索引这一步，改动面最小。Neowing 是同一套页面结构，但需新增一个 site。
- **注意**：只对「目录号」有效，13 位 JAN 直接拼 `/product/<JAN>` 全部 404；需要先做 JAN → 品番（见 A3）。无连字号变体（如 `PROT2351`）也全部 404，必须保留原编号格式。

### A2. 国立国会図書館サーチ（NDL Search）OpenSearch ⭐ 权威元数据

- **URL 模板**：`https://ndlsearch.ndl.go.jp/api/opensearch?any=<目录号>&cnt=10`（网页版 `https://ndlsearch.ndl.go.jp/search?cs=bib&keyword=<目录号>`）
- **命中**：`dc:identifier` 精确等于目录号（去 `-` 归一化后）**9/45**：`SICC-19060`、`ALCD-7291`、`ALCD-9243`、`COCQ-85534`、`AVCL-84153`、`AVCL-84152`、`AVCL-84157`、`THCD-591`、`VVCL-2095`。
- **返回**：RSS/XML，字段 `title`、`dc:creator`（艺人/作曲家）、`dc:publisher`（厂牌）、`dc:date`（年）、`dc:identifier`（**発売番号 = 目录号**）、`dcndl:price`、`category=録音資料`、`description`（含タイトル読み / 責任表示）、`link`（永久书目页）。
- **实例**：`SICC-19060` → `管弦楽曲集` / `Ravel, Maurice, 1875-1937` / `Sony Music Labels` / `2023` / `3000円`；网页版还显示「発売番号 SICC-19060」「ラヴェル, パーヴォ・ヤルヴィ [指揮], パリ管弦楽団 [演奏]」。
- **优点**：免费、无认证、无 WAF、服务端 XML，最适合做「查到标题/艺人/年份」的权威兜底。**缺点**：没有封面图、没有实时价格（只有定价），且只收录向国会图书馆缴送的国内盘；并发会返回 `429 同時アクセス数の上限`，本次 45 个串行 + 1.2s 间隔仍有 7 次 429，重试后成功 → 落地需 ~1 req/s 节流与退避重试。
- **实测参数**：`any=` 有效；`title=` 查不到（品番不在题名索引）；`keyword=` 和 `/api/sru` 超时；`cnt=10` 正常。

### A3. Yahoo! JAPAN 検索（加引号精确匹配）⭐ 覆盖面最广的聚合渠道

- **URL 模板**：`https://search.yahoo.co.jp/search?p="<编号>"`（`"` 需 URL 编码为 `%22`）
- **命中**（45 个编号全部跑完）：39/45 有站外结果链接；**34/45 命中已知 CD 相关域名**；27/45 的摘要里直接出现 ≥3 个 `品番 / JAN / 規格品番 / 発売日 / アーティスト / 収録曲 / レーベル / 商品番号 / SKU` 字段。`MAR-233846`、`MAR-233851` 的摘要字段很全但 Reader 未带出链接，属人工复核确认的额外命中。
- **索引到的站点**（都是现有渠道没有的）：`tower.jp`（規格品番 + SKU）、`www.biccamera.com`（型番 / ジャンル / アーティスト名 / 収録曲数）、`books.rakuten.co.jp`（JAN / 品番 / 総曲数 / 収録時間）、`item.rakuten.co.jp`、`www.neowing.co.jp`、`www.cdjapan.co.jp`、`joshinweb.jp`、`diskunion.net`（規格番号 / EAN / 発売日）、`www.hmv.co.jp`、`www.suruga-ya.jp` / 駿河屋（型番 / JANコード）、`shopping.yahoo.co.jp`、`www.amazon.co.jp`、`7net.omni7.jp`、`shopping.bookoff.co.jp`、`shopping.jreast.co.jp`、`jp.mercari.com`、`paypayfleamarket.yahoo.co.jp`、`www.taobao.com`，以及厂牌官网（`sonymusic.co.jp`、`avex.jp`、`columbia.jp`、`universal-music.co.jp`、`wmg.jp`、`marquee.co.jp`、`kojimarokuon.com`）、乐评/古典 CD 资料站（`mikiki.tokyo.jp`、`www.cadenza-cd.com`、`www.wakuwakudo.net`、`www.aria-cd.com`、`classicalcd.la.coocan.jp`、`ml.naxos.jp`、`wmlife.themedia.jp`、`www.cdjournal.com`、`vgmdb.net`）。
- **能解决 JAN → 品番的映射**（本次验证的关键能力）：
  | JAN | Yahoo 摘要给出的品番 / 标题 | 二级链路验证 |
  | --- | --- | --- |
  | `4935228143702` | 品番 `FAMC-154`，楽天ブックス：JAN / 販売元 KADOKAWA / 13 曲；tower.jp：規格品番 FAMC-154、SKU 4935228143702 | `/product/FAMC-154` 在 CDJapan、Neowing 都返回完整商品页 |
  | `4580380270485` | 商品コード `ODCP-8`，発売日 2014/12/3、定価 2,343 円、Gotch / Live in Tokyo | `/product/ODCP-8` 两站都命中 |
  | `4988002778355` | ディスクユニオン：規格番号 `NCS10208`、EAN 4988002778355、発売日 2018/11/02、ANYTIME FUSION!2 / SACD | `/product/NCS-10208` 404，但书目信息已足够 |
  | `4526180652618` | JRE MALL：THE SEARCH FOR GOD / ジミーウィスパーズ、2,530 円 | — |
  | `4580211854136` | tower.jp、shopping.bookoff.co.jp | — |
- **其它实例**：`TWSA-1137` → Mikiki「品番：TWSA-1137 オリジナルリリース：1982年11月21日」+ tower.jp「レーベル：Tower to the People/Columbia」；`0302753BC` → tower.jp「規格品番 0302753BC、SKU 885470027531」；`CDSMBA-023` → 古典 CD 专门店（カデンツァ / 湧々堂 / アリアCD）给出「ザンデルリング＆仏国立管、シューマン：交響曲第1番、￥3,850」。
- **访问方式（重要）**：
  - 直连 `curl` / Puppeteer 都会被限流：**连续约 38 次后出现 Yahoo 安全校验页**，之后全部 `429`。本次第一批量把代理出口 IP 打进了限流，连 Puppeteer + stealth 的 45 次精确搜索也全是 429。因此**不适合直接做批量主渠道**，适合人工/低频兜底。
  - 可行做法：`https://r.jina.ai/https://search.yahoo.co.jp/search?p=%22<编号>%22`（Jina Reader 转发，仓库 `scripts/verify-search-urls.mjs` 的 `--reader` 已用同款做对照诊断）。用 Jina 自己的出口跑完 45 个编号**无一次 429**，返回干净 Markdown：结果标题 + 链接 + 含品番/JAN/発売日的摘要，可直接喂给现有 `parser/search-html.ts` / LLM 解析链路。`s.jina.ai`（Jina Search）需要 API Key，返回 401，未采用。
- **风险**：摘要本身是二手信息，需按「站外链接域名白名单 + 编号精确匹配 + 字段校验」过滤；本次 `PROT-2351`、`ATS-9382`、`RTO-332CD`、`VRC-540` 的结果全是无关噪声（Reddit / 汽配 / 学校网站），`KKC-2516` 主要命中 Facebook。限定 `site:` 或域名白名单可显著降低误判。

### B. 补充渠道

- **Yahoo! オークション**（`https://auctions.yahoo.co.jp/search/search?p=<编号>`，需 Puppeteer 渲染）：`TWSA-1137` 命中 1 件「河合奈保子 ブリリアント TWSA－1137 ★高音質 Super Audio HYBRID盤」当前 3,600 円 / 即決 3,700 円，适合补在售价、绝版盘行情；但 6 个抽样里另外 5 个都显示「`<编号>` に一致する商品はありません。関連する商品を表示しています」，**必须识别这句话**，否则会把无关推荐商品当成命中。Yahoo!フリマ / paypayfleamarket 的商品也通过 Yahoo 搜索索引被带到（如 `TWSA-1138`、`WQCP-1628`）。
- **駿河屋 / ディスクユニオン / ジョーシン / ビックカメラ / 楽天ブックス / タワーレコード**：商品页里都有「型番（品番）/ 規格品番 / JANコード / SKU / 発売日 / アーティスト名」，是 A3 摘要的数据源，也是「拿到链接后再抓详情」的候选。历史 git 提交 `c9d6cc5`、`e13b831` 曾下线过 HMV / Yahoo / Tower / 駿河屋渠道，README.md:36 有记录；本次直连多数被 WAF 挡（见第 4 节），所以建议优先用搜索引擎摘要而不是复活整站爬虫。
- **Discogs `barcode=`（当时的现有能力，非新渠道）**：`src/main/queries/discogs.ts:329-401` 曾实现条码反查，只被手机扫码调用，把 13 位 JAN 改走 LAN 扫码流程曾是改善这 5 个 JAN 的办法。该链路已随手机端功能移除（2026-12-12），以下仅为当时的分析记录。无 token 直连 `api.discogs.com` 返回 401，故本次未用真实凭据验证命中率。
- **楽天 API（未验证，需凭据）**：`https://app.rakuten.co.jp/services/api/IchibaItem/Search/20170706?applicationId=<免费 applicationId>&keyword=<品番或 JAN>` 可返回 itemName / price / 图片；Yahoo!ショッピング / Amazon PA-API 类似。本次没有相关 applicationId，未实测，仅作为后续可选项记录。

### 三渠道并集覆盖

| 口径 | 覆盖 |
| --- | --- |
| A1 直达商品页 | 14/45 |
| A2 NDL | 9/45 |
| A3 Yahoo（CD 相关域名线索） | 34/45 |
| **三者并集** | **36/45（80%）**；若只算「摘要里直接出现 ≥3 个 CD 字段」的严口径，则为 31/45（69%） |

**仍未找到有效信息的 9 个**：`PROT-2351`、`UYCK-15437`、`VRC-540`、`ALCD-78288`、`PROC-1386`、`TWSA-1149`、`ATS-9382`、`RTO-332CD`、`VCL-65862`。这些编号加引号 / 不加引号在 Yahoo 都只有无关结果，直达商品页（含无连字符变体）、NDL、Yahoo 拍卖也均无匹配，可能是极其冷门、非日版、编号抄录有误或已完全下架的盘。建议先人工核对编号来源，再考虑用封面以图搜物（现有淘宝 / 闲鱼渠道）。

## 3. 45 个编号逐条覆盖表

`直达` = A1 CDJapan/Neowing 商品页；`NDL` = A2 発売番号精确命中；`Yahoo` = A3 命中 CD 相关域名且摘要/结果数合理；`线索` 为 JAN 反查到的品番或主要来源域名。

| 编号 | 直达 | NDL | Yahoo | 线索 |
| --- | --- | --- | --- | --- |
| `NCS-10146` | ✓ | — | ✓ | 7net.omni7.jp, www.suruga-ya.jp |
| `4935228143702` | — | — | ✓ | **FAMC-154**（→ 直达命中） |
| `4580380270485` | — | — | ✓ | **ODCP-8**（→ 直达命中） |
| `4988002778355` | — | — | ✓ | **NCS10208**, diskunion.net |
| `TWSA-1137` | — | — | ✓ | mikiki.tokyo.jp, tower.jp |
| `PROT-2351` | — | — | — | — |
| `OVEP-00021` | — | — | ✓ | joshinweb.jp |
| `UYCK-15437` | — | — | — | — |
| `VRC-540` | — | — | — | — |
| `WQCP-1628` | — | — | ✓ | wmlife.themedia.jp, tower.jp |
| `NCS-88015` | — | — | ✓ | classicalcd.la.coocan.jp, www.suruga-ya.jp |
| `ALCD-78288` | — | — | — | — |
| `PROC-1386` | — | — | — | — |
| `TWSA-1149` | — | — | — | — |
| `ATS-9382` | — | — | — | — |
| `TWSA-1138` | — | — | ✓ | mikiki.tokyo.jp, tower.jp |
| `OPK-7064` | — | — | ✓ | www.amazon.co.jp, www.cadenza-cd.com |
| `RTO-332CD` | — | — | — | — |
| `SICC-19060` | ✓ | ✓ | ✓ | www.sonymusic.co.jp, ebravo.jp |
| `ALCD-7291` | — | ✓ | ✓ | ml.naxos.jp, kojimarokuon.com |
| `ALCD-9243` | — | ✓ | ✓ | kojimarokuon.com, www.biccamera.com |
| `4526180652618` | — | — | ✓ | shopping.jreast.co.jp（THE SEARCH FOR GOD） |
| `4580211854136` | — | — | ✓ | tower.jp, shopping.bookoff.co.jp |
| `WQCC-184` | — | — | ✓ | wmg.jp, tower.jp |
| `COCQ-85534` | ✓ | ✓ | ✓ | columbia.jp, anamall.ana.co.jp |
| `10CW1013` | — | — | ✓ | diskunion.net |
| `0302753BC` | — | — | ✓ | tower.jp（規格品番）, classicalcd.la.coocan.jp |
| `WQCQ-877` | — | — | ✓ | tower.jp, jp.mercari.com |
| `TWSA-1136` | — | — | ✓ | mikiki.tokyo.jp, tower.jp |
| `UCGG-9177` | ✓ | — | ✓ | www.universal-music.co.jp, www.cdjapan.co.jp |
| `AVCL-84153` | ✓ | ✓ | ✓ | avex.jp, item.rakuten.co.jp |
| `AVCL-84152` | ✓ | ✓ | ✓ | anamall.ana.co.jp, item.rakuten.co.jp |
| `VCL-65862` | — | — | — | — |
| `MAR-223629` | ✓ | — | ✓ | www.biccamera.com, www.neowing.co.jp |
| `MAR-233851` | ✓ | — | △ | 摘要有「カタログ番号 MAR 233851-4 / 定価 ¥6,930」 |
| `MAR-233846` | ✓ | — | △ | 摘要有「型番 MAR-233846 / 発売日 2023/5/25 / ピーター・フェルナンデス」 |
| `MAR-223742` | ✓ | — | ✓ | marquee.co.jp, shopping.jreast.co.jp |
| `MAR-223759` | ✓ | — | ✓ | marquee.co.jp |
| `AVCL-84157` | ✓ | ✓ | ✓ | avex.jp, search.rakuten.co.jp |
| `NIKU-9060` | — | — | ✓ | www.amazon.co.jp |
| `CDSMBA-023` | — | — | ✓ | www.cadenza-cd.com, www.wakuwakudo.net |
| `KKC-2516` | — | — | ✓ | joshinweb.jp, www.amazon.co.jp |
| `THCD-591` | ✓ | ✓ | ✓ | joshinweb.jp, www.hmv.co.jp |
| `TWSA-1154` | — | — | ✓ | classicalcd.la.coocan.jp |
| `VVCL-2095` | ✓ | ✓ | ✓ | anamall.ana.co.jp, www.sonymusic.co.jp |

> △ = Yahoo 摘要含完整 CD 字段，但 Jina Reader 未带出站外链接，人工复核确认有效。

## 4. 负结果清单（试过但不值得做渠道）

| 渠道 | 结果 |
| --- | --- |
| `tower.jp/search?q=`、`www.biccamera.com/bc/search/?q=` | 403（WAF），Puppeteer + stealth + 代理仍 403；`r.jina.ai/https://tower.jp/...` 也 403。**但 Yahoo 摘要里有 tower.jp 的規格品番 / SKU**，走索引更现实 |
| `www.hmv.co.jp/search/?keyword=` | Puppeteer `ERR_TIMED_OUT`；`r.jina.ai` 可读但无结果；Yahoo 摘要里有 HMV 链接可用 |
| `www.surugaya.jp` / `auctions.yahoo.co.jp` curl | 拍卖站 HTML 是 JS 空壳（需 Puppeteer 才有商品列表）；駿河屋 `ERR_CONNECTION_CLOSED`，但 Yahoo 摘要里有 `www.suruga-ya.jp` 的「型番 / JANコード」 |
| `www.amazon.co.jp/s?k=` | 503 / 继续购物拦截页（curl + 代理）；只有 Yahoo 索引里的商品页可读 |
| `shopping.yahoo.co.jp/search?p=` | 500；但 `shopping.yahoo.co.jp/products/...` 通过 Yahoo 索引可读 |
| `books.rakuten.co.jp/search?keyword=` | 所有关键词返回同一 36KB 页面（无结果）；`search.rakuten.co.jp/search/mall/` 返回 43 字节 |
| `kojimarokuon.com/search/?q=` | 6/6 返回 `local_rate_limited`（429，18 字节）——现有 Kojima 渠道在批量下会被本地限流 |
| `api.discogs.com/database/search?barcode=` | 无 token 401（应用内已有 token，见 B 节） |
| `musicbrainz.org/ws/2/release/?query=catno:` / `barcode:` | 免费但本批 45 个编号基本查不到（抽样 `count=0`，部分 503 busy），不适合做这批盘的兜底 |
| `ndlsearch.ndl.go.jp/api/opensearch?title=` / `keyword=` / `/api/sru` | 查不到品番 / 超时，只有 `any=` 有效 |
| `www.google.com/search` | curl 返回 `enablejs` 跳转页；Puppeteer + 代理 IP 直接 429「通常と異なるトラフィック」 |
| `www.bing.com/search?q="<编号>"` | 精确引号查询基本「結果がありません」，放开引号全是词典 / 工业件噪声 |
| `html.duckduckgo.com/html/` | 202 + 人机验证 challenge |
| `vgmdb.net`、`www.cdjournal.com` | 403 / Cloudflare "Just a moment..."，但两者的页面会被 Yahoo 索引到（`VVCL-2095`、`AVCL-84153`） |
| `joshinweb.jp/dp/<JAN>.html` 直连 | 403 Access Denied；Yahoo 摘要可用 |
| `cdsvinyljapan.com`（Shopify） | Google 索引的旧商品页含「Catalog No.: MAR223629 / JAN」，但 `/search?q=<品番>` 返回 0 products，那个商品页现在 404；`/search/suggest.json` 也为空 → 只能靠搜索引擎缓存，不稳定 |
| `s.jina.ai/<query>` | 401 需要 API Key |
| `r.jina.ai/https://search.yahoo.co.jp/...` | ✅ 可用（见 A3）；`r.jina.ai/https://www.hmv.co.jp/...` 也可读，但 tower.jp 仍 403 |

## 5. 后续落地建议（仅建议，本次未实施）

按性价比排序：

1. **A1 直达商品页**：把「目录号 → `/product/<目录号>` 猜 URL + 校验 `Catalog No.` / `商品番号` 与输入一致」作为现有 CDJapan 智能搜索的补充路径；Neowing 作为同结构的第二个 site，补日文标题、発売日、価格、封面。对已有架构改动最小，14/45 立刻可查。
2. **A3 搜索引擎摘要 + JAN → 品番**：用 `r.jina.ai` 转发 Yahoo! JAPAN 加引号查询，解析结果链接与摘要；把检索到的品番回灌 A1 的直达链路，可覆盖 5 个 JAN 中的 2 个并保留其余的标题 / 価格线索。必须做域名白名单、编号精确匹配、`isBlockedPage` 类似的错误页判定，且严格节流（避免 Yahoo 429）。
3. **A2 NDL**：作为纯 HTTP/XML 的权威兜底，放在最后一层；约 1 req/s + 429 退避；只填标题 / 艺人 / 厂牌 / 年份 / 定价，不指望封面与实时价格。
4. **代码层面之外**：调研当时 13 位 JAN 建议优先走 LAN 扫码 / 条码解析（Discogs `barcode=`），而不是批量搜索输入框；该链路已随手机端功能移除（2026-12-12）。
5. 若要复活 HMV / Tower / 駿河屋 等整站抓取，注意历史提交 `c9d6cc5` / `e13b831` 已下线过这些渠道，本次实测 WAF 依旧严格，建议只做「搜索结果链接 → 详情页」的按需抓取。

**安全约定延续**：以后任何需要启动 Electron 的验证，仍按 `AGENTS.md` 的配置安全章节执行（`--user-data-dir` 前置隔离、`check:settings` 前后体检、剥离 `ELECTRON_RUN_AS_NODE` 与 `SETTINGS_ENCRYPTION_KEY`）；本次调研完全没有触发这些路径。

## 6. 复现命令

```bash
# A1 直达商品页
curl --proxy socks5h://127.0.0.1:1080 -L 'https://www.neowing.co.jp/product/MAR-223629' | grep -E 'og:title|商品番号|JAN/ISBN|発売日'

# A2 NDL OpenSearch
curl --proxy socks5h://127.0.0.1:1080 -L 'https://ndlsearch.ndl.go.jp/api/opensearch?any=SICC-19060&cnt=10'

# A3 Yahoo 精确搜索（经 Jina Reader 转发，避免 Yahoo 限流）
curl --proxy socks5h://127.0.0.1:1080 -L \
  'https://r.jina.ai/https://search.yahoo.co.jp/search?p=%22MAR-223629%22'

# 现有渠道对照：搜索索引为空，但商品页存在
curl --proxy socks5h://127.0.0.1:1080 -L 'https://www.cdjapan.co.jp/searchuni?q=MAR-223629' | grep -c '/product/MAR-223629'
```

探测脚本、原始 HTML/XML 与逐条统计在 `/tmp/cdprobe/`（`prod-results.json`、`ndl-results.json`、`jinay.json`、`yahoo-browser.json` 等），未提交进仓库。

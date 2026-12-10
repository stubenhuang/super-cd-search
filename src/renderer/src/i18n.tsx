import { createContext, useCallback, useContext, useMemo } from 'react'
import type { ReactNode } from 'react'
import { MAX_SEARCH_INPUT_CATALOGS } from '../../shared/search'

type Params = Record<string, string | number>

const zh = {
  // App header / chrome
  'panel.input': '输入',
  'panel.results': '结果',
  'tab.search': '搜索',
  'settings.buttonTitle': '设置',
  'currency.usdTitle': '美元',
  'currency.cnyTitle': '人民币',

  // Input area
  'input.placeholder':
    '输入目录号（每行一个，或用逗号分隔）\n\n示例：\nTOCP-53001\nBVCP-21002\nSRCL-3101',
  'input.defaultStockLocation': '默认库存位置',
  'input.defaultStockLocationHint': '点「搜索」时的值会预填给本批商品，重启应用后清空',
  'input.searchSources': '搜索源',
  'searchSources.selected': '已选 {count} 个搜索源',
  'searchSources.empty': '未选择搜索源',
  'searchSources.selectAll': '全选',
  'searchSources.clear': '清空',
  'searchSources.paid': '按次计费',
  'searchSources.paidHint': '需要在「闲鱼 (Apify)」中配置 Token，按次计费',
  'searchSources.local': '本地登录态',
  'searchSources.localHint': '淘宝使用独立会话分区的本地拍立淘图搜，首次使用需扫码登录',
  'searchSources.gated': '需配置+代理',
  'searchSources.badge.credentials': '需 API 凭据',
  'searchSources.reason.smartConfig': '需在「设置 → 智能搜索配置」中填写腾讯云 TokenHub 广州站 API Key',
  'searchSources.reason.smartSite': '需在「设置 → 智能搜索配置」中勾选至少一个拉取网页（旧版 Yahoo / メルカリ / 駿河屋 勾选已下线，请重新勾选）',
  'searchSources.reason.proxy': '需在「设置 → 代理」中启用并填写 SOCKS 代理地址与端口',
  'searchSources.reason.discogsToken': '需在「设置 → API 凭证」中填写 Discogs API Token，才能选择该搜索源',
  'searchSources.reason.ebayCredentials': '需在「设置 → API 凭证」中填写 eBay Client ID 与 Client Secret，才能选择该搜索源',
  'search.button': '搜索',
  'search.searching': '搜索中...',
  'search.cancelling': '取消中...',
  'search.cancelTitle': '取消',

  // Errors
  'error.noCatalog': '请至少输入一个目录号',
  'error.maxCatalog': `最多允许 ${MAX_SEARCH_INPUT_CATALOGS} 个目录号`,
  'mobile.addedToast': '已从手机添加编号：{catalogNumber}',
  'error.noPlatforms': '请先在搜索页至少勾选一个搜索源',
  'error.noAvailablePlatforms': '当前勾选的搜索源均不可用，请先在「设置」中配置对应 API 凭证、智能搜索 API Key / 网页勾选与代理',
  'error.queryFailed': '查询失败',

  // Progress / results
  'progress.done': '{done}/{total} 完成',
  'progress.cancelling': '正在取消...',
  'progress.querying': '查询中...',
  'results.placeholder': '搜索结果将显示在这里。',

  // Result cards
  'result.lowest': '★ 最低价',
  'result.highest': '▲ 最高价',
  'result.noImage': '无图',
  'result.viewDetails': '查看详情 →',
  'result.fixedPrice': '固定价格',
  'result.priceRange': '价格范围',
  'result.titleClick': '点击查看详细信息',
  'result.statusChallenge': '待验证',
  'result.statusChallengeHint': '请稍后重试',
  'result.statusChallengeTitle': '需要验证',
  'result.statusError': '请求错误',
  'result.statusErrorDefault': 'Error',
  'result.statusNotFound': '未找到',

  // Summary row (compact one-line-per-catalog view)
  'result.statusFound': '已找到',
  'result.resultsSummary': '共 {total} 条结果（{found} 条已找到）',
  'summary.cover': '封面',
  'summary.status': '状态',
  'summary.error': '错误',
  'summary.detail': '详细信息',
  'summary.priceAll': '全部价格',
  'summary.results': '结果数',
  'summary.row.lowest': '最低价',
  'summary.morePlatforms': '+{count} 平台',

  // Settings — navigation & chrome
  'settings.title': '设置',
  'settings.close': '关闭',
  'settings.badge': '配置',
  'settings.footerHint': '更改将在下次搜索时生效',
  'settings.cancel': '取消',
  'settings.save': '保存',
  'settings.saving': '保存中...',
  'settings.saved': '设置已保存',
  'settings.saveFailed': '保存设置失败',

  'nav.api': 'API 令牌',
  'nav.proxy': '代理',
  'nav.lan': '局域网连接',
  'nav.barcodeProviders': '条码解析供应商',
  'nav.apify': '闲鱼 (Apify)',
  'nav.feishu': '飞书多维表格',
  'nav.llm': '智能搜索配置',
  'nav.backup': '备份与恢复',
  'nav.about': '关于',

  // About & auto update
  'about.desc': '应用会自动检查 GitHub 上的新版本并在后台下载，下载完成后提示你重启升级。便携版 / 开发版不支持自动更新，请到 GitHub 下载安装包。',
  'about.currentVersion': '当前版本',
  'about.autoUpdate': '自动检查更新',
  'about.autoUpdateDesc': '每次启动时检查 GitHub 上的新版本',
  'about.checkNow': '检查更新',
  'about.checking': '正在检查更新…',
  'about.idle': '尚未检查更新',
  'about.upToDate': '当前已是最新版本',
  'about.available': '发现新版本 {version}，正在后台下载…',
  'about.downloading': '正在下载更新 {percent}%',
  'about.downloaded': '新版本 {version} 已下载完成，重启即可升级',
  'about.download': '下载更新',
  'about.install': '重启并升级',
  'about.checkFailed': '检查更新失败：{error}',
  'about.unsupported': '当前版本不支持自动更新（开发版或便携版），请到 GitHub 下载安装包',
  'about.viewOnGithub': '在 GitHub 查看',
  'about.releaseNotes': '更新说明',
  'update.banner.available': '发现新版本 {version}，正在后台下载…',
  'update.banner.downloading': '正在下载更新 {percent}%',
  'update.banner.downloaded': '新版本 {version} 已下载完成',
  'update.banner.install': '重启升级',
  'update.banner.later': '稍后',

  // Backup & restore
  'backup.desc': '将全部设置（含 API 密钥）导出为加密文件；导入时需输入相同密码。局域网配对凭证不会包含在内。',
  'backup.password': '设置密码',
  'backup.passwordHint': '至少 8 位',
  'backup.confirmPassword': '确认密码',
  'backup.export': '导出设置文件',
  'backup.exporting': '导出中…',
  'backup.import': '选择文件并导入',
  'backup.importing': '导入中…',
  'backup.importPassword': '备份密码',
  'backup.importHint': '导入后仅覆盖文件中实际包含的配置项。',
  'backup.exportDone': '设置已导出到加密文件',
  'backup.importDone': '设置已导入并生效',
  'backup.error.weak': '密码至少需要 8 位',
  'backup.error.mismatch': '两次输入的密码不一致',
  'backup.error.badPassword': '密码错误，无法解密',
  'backup.error.corrupt': '备份文件损坏或格式不正确',
  'backup.error.unsupported': '备份文件版本过新，请升级应用后再导入',
  'backup.error.io': '文件操作失败',

  // API tokens
  'api.desc': '为各平台配置 API 凭证。令牌会加密存储。',
  'api.discogs.pat': 'Personal Access Token',
  'api.discogs.patPlaceholder': '你的 Discogs API 令牌',
  'api.ebay.clientId': 'Client ID',
  'api.ebay.clientIdPlaceholder': '你的 eBay Client ID',
  'api.ebay.clientSecret': 'Client Secret',
  'api.ebay.clientSecretPlaceholder': '你的 eBay Client Secret',

  // Proxy
  'proxy.desc': '通过 SOCKS5 代理转发网页抓取、Discogs / eBay / Apify 请求、封面图下载与自动更新，用于隐私保护或地区访问。',
  'proxy.enable': '启用 SOCKS5 代理',
  'proxy.enableDesc': 'LLM、飞书、汇率与局域网服务仍直连',
  'proxy.host': '主机',
  'proxy.port': '端口',

  // LAN connection
  'lan.buttonTitle': '局域网连接',
  'lan.desc': '在本机启动一个只监听局域网地址的 HTTP 服务。手机与电脑连接同一 Wi-Fi 后，扫描二维码即可访问。服务绝不会绑定公网地址。',
  'lan.enable': '启用局域网连接',
  'lan.enableDesc': '允许同一局域网内的手机扫码连接到本机',
  'lan.bindAddress': '绑定 IP',
  'lan.refresh': '刷新检测',
  'lan.autoDetect': '自动检测（推荐）',
  'lan.customAddress': '手动输入…',
  'lan.customAddressLabel': '手动输入局域网 IPv4 地址',
  'lan.bindHint': '只会绑定 192.168.x.x / 10.x.x.x / 172.16-31.x.x 等局域网地址；公网 IP 会被拒绝。',
  'lan.providers': '条码解析供应商',
  'lan.providersDesc': '手机扫码后按从上到下的顺序查询；高置信度命中会直接添加并停止，低置信度会在手机上列出候选。',
  'lan.moveUp': '上移',
  'lan.moveDown': '下移',
  'lan.disableProvider': '取消该供应商',
  'lan.disabledProviders': '已取消的供应商',
  'lan.port': '端口',
  'lan.stateRunning': '服务运行中：http://{host}:{port}/',
  'lan.stateDisabled': '服务未启用。保存并启用后才会显示二维码。',
  'lan.stateError': '服务启动失败：{error}',
  'lan.stateNoNetwork': '未检测到局域网 IPv4 地址，请手动选择或输入',
  'lan.unknownError': '未知错误',
  'lan.scanHint': '使用手机相机扫描二维码，手机与电脑需连接同一局域网。',
  'lan.qrAlt': '局域网连接二维码',
  'lan.regenerateToken': '更换访问令牌',
  'lan.regenerating': '更换中…',
  'lan.tokenRegenerated': '访问令牌已更换，旧二维码立即失效',
  'lan.tokenRegenerateFailed': '更换访问令牌失败',

  // Search cache (shown in the "关于" section)
  'cache.label': '搜索缓存',
  'cache.desc': '清除本地缓存的查询结果与详情页数据',
  'cache.clear': '清空搜索缓存',
  'cache.cleared': '已清空搜索缓存',
  'cache.clearFailed': '清空缓存失败',

  // LLM
  'llm.desc': '「智能搜索」渠道固定使用腾讯云 TokenHub 广州站与 hy4-flash 解析被勾选网页的结果，并拉取高置信结果的商品详情页；整段检索只用一个可配置的总超时。现有 5 个可勾选网页：2 个走 Chrome 渲染 + LLM 解析（CDJapan 另会先尝试 /product/<目录号> 直达），3 个走纯 HTTP 确定性解析（Neowing 商品页直达、经 Jina Reader 转发的 Yahoo! JAPAN 精确摘要、NDL Search 书目）。',
  'llm.apiKey': 'API Key',
  'llm.endpointHint': '固定端点与模型，仅需填入 API Key；广州站与新加坡站 Key 不互通，且需先在控制台开通 hy4-flash 模型服务（未开通返回 402）',
  'llm.timeoutSeconds': '搜索总超时（秒）',
  'llm.timeoutHint': '默认 30 秒，可设 10–120 秒；单个目录号一次检索的墙钟上限，到点时取消所有网页抓取与 LLM 请求，已完成的高置信结果仍会展示。单个页面 / 请求仍受底层网络超时保护。',
  'llm.platformSelection': '拉取网页',
  'llm.smartSourcesHint': '勾选的网页会被「智能搜索」渠道查询；未填 API Key、一个网页都没勾或代理未配时，该渠道在搜索页置灰不可用。新增 3 个网页默认不勾，旧配置的勾选保持不变。纯 HTTP 源同样走 SOCKS 代理并各自按域节流：Neowing 只拼原格式目录号（13 位 JAN 不会拼进 /product/），Yahoo 摘要经 Jina Reader 转发且只发送编号、不发送凭据，NDL 只提供权威书目、无封面与实时价格。LLM API 原生直连且已关闭深度思考；旧版 Yahoo / メルカリ / 駿河屋 整站渠道已下线。',
  'llm.kind.html': '网页渲染 + LLM 解析',
  'llm.kind.direct': '纯 HTTP 商品页直达',
  'llm.kind.metadata': '搜索摘要与权威书目',

  // Xianyu is the only remaining paid Apify source; Taobao uses a local session.
  'apify.desc': '闲鱼是「文字源跑完后」才执行的按次计费 Apify 渠道，请先在搜索页的「搜索源」下拉中勾选并填写 Apify API Token。它会把封面下载成 base64 传给图搜 Actor，取第一条 item 的图片作为结果卡片封面。淘宝已改为本地登录态的拍立淘图搜，不再使用 Apify，也不需要此处的 Token。',
  'apify.token': 'Apify API Token',
  'apify.tokenPlaceholder': '在 Apify Console → API & Integrations 获取',
  'apify.tokenHint': '令牌仅保存在本机加密配置中，并通过 Authorization 请求头发送，不会写入日志。',
  'apify.actors': 'Actor 配置',
  'apify.limits': '运行参数',
  'apify.xianyuActor': '闲鱼 Actor ID',
  'apify.actorHint': '可填 用户名~名称 或 用户名/名称 形式。',
  'apify.maxItems': '闲鱼最大条数',
  'apify.maxItemsHint': '每次闲鱼图搜返回的商品上限（1-1500，默认 3）。',
  'apify.timeoutMs': 'Actor 超时（毫秒）',
  'apify.timeoutHint': '整段 Actor 运行的墙钟上限；取消批次会立即停止轮询。',

  // Feishu Bitable archiving (manual 入库)
  'feishu.desc': '搜索结果不再自动同步。在结果行点「入库」，确认并编辑商品详情后才会按目录号写入飞书智能多维表格；重复入库会更新同一编号的记录。首次入库会自动补建所需字段（含价格与库存位置）。',
  'feishu.primaryHint': '前置设置：请把飞书表格第一列（主字段 / 索引列）命名为「编号」。飞书不允许通过 API 更换主字段，应用也不会自动创建这一列；主字段不是「编号」时入库会报错。',
  'feishu.enable': '启用飞书入库',
  'feishu.enableDesc': '默认关闭。未启用或配置不完整时不会发起任何飞书请求，也无法入库。',
  'feishu.imageHint': '图片会作为附件写入汇总表的 coverUrl 列：请在飞书里把该列字段类型设为「附件」，应用需开通「查看、评论、编辑和管理多维表格」或「上传图片和附件到云文档」权限并发布版本。若该列仍是文本类型，图片会以 URL 文本保存。飞书改字段类型会清空该列已有的 URL 文本且不可恢复，应用不会自动修改字段类型。',
  'feishu.credentials': '自建应用凭证',
  'feishu.appId': 'App ID',
  'feishu.appIdPlaceholder': '飞书开放平台 → 应用详情 → 凭证与基础信息',
  'feishu.appSecret': 'App Secret',
  'feishu.appSecretPlaceholder': '应用凭证中的 App Secret',
  'feishu.appToken': '多维表格 App Token',
  'feishu.appTokenPlaceholder': '表格 URL 中 /base/ 后面的一段',
  'feishu.tableId': 'Table ID',
  'feishu.tableIdPlaceholder': '表格 URL 中 ?table= 后面的值',
  'feishu.hint': '应用需开通「查看、评论、编辑和管理多维表格」权限并发布版本；App Secret 与访问令牌只保存在本机加密配置中，仅通过 Authorization 请求头发送，不写入日志。',
  'feishu.test': '测试连接',
  'feishu.testing': '测试中...',
  'feishu.testFailed': '测试连接失败',
  'feishu.syncFailed': '入库失败：{error}',
  // Results-header indicator (hover / pinned popover with the last 10 tasks).
  'feishu.indicator.title': '飞书同步进度',
  'feishu.indicator.hint': '悬停查看最近 10 条同步进度，点击可固定',
  'feishu.indicator.recent': '最近 {count} 条同步',
  'feishu.indicator.empty': '暂无同步记录',
  'feishu.indicator.pinned': '已固定 · Esc 关闭',
  'feishu.indicator.running': '{count} 进行中',
  'feishu.indicator.failed': '{count} 失败',
  'feishu.indicator.done': '{count} 条完成',
  'feishu.indicator.skipped': '已跳过',
  'feishu.indicator.unknownCatalog': '未知目录号',
  'feishu.progress.phase.queued': '排队中',
  'feishu.progress.phase.validating': '检查飞书配置',
  'feishu.progress.phase.fields': '同步表格字段',
  'feishu.progress.phase.lookup': '查找已有记录',
  'feishu.progress.phase.cover': '处理商品封面',
  'feishu.progress.phase.writing': '写入飞书表格',
  'feishu.progress.phase.done': '入库完成',
  'feishu.progress.phase.error': '入库失败',
  'feishu.progress.retry': '重试',

  // 入库 dialog
  'archive.title': '入库到飞书',
  'archive.button': '入库',
  'archive.archived': '已入库',
  'archive.section.info': '商品信息',
  'archive.section.price': '价格与库存',
  'archive.name': '专辑名',
  'archive.artist': '艺术家',
  'archive.condition': '品相',
  'archive.conditionHint': '点击输入框可查看最近使用过的品相',
  'archive.conditionNoMatch': '没有匹配的历史输入',
  'archive.image': '商品图片（单选）',
  'archive.noImage': '不使用图片',
  'archive.imageHint': '从各平台封面与商品图片中选择一张；也可上传、粘贴（⌘V / Ctrl+V）、点「从剪贴板粘贴」或拖入图片。JPG / PNG / WebP 保留原格式，其它位图自动转 PNG，≤ 8MB。',
  'archive.uploadLocalImage': '上传本地图片',
  'archive.pasteImage': '从剪贴板粘贴',
  'archive.localImage': '本地 / 粘贴图片',
  'archive.localImageUnsupported': '不是支持的图片格式（JPG / PNG / WebP 等位图）',
  'archive.localImageTooLarge': '图片不能超过 8MB',
  'archive.localImageEmpty': '图片文件为空',
  'archive.localImageReadFailed': '图片读取失败，请重试',
  'archive.clipboardEmpty': '剪贴板中没有图片',
  'archive.clipboardReadFailed': '读取剪贴板失败，请重试',
  'archive.imageConvertFailed': '无法转换此图片格式，请改用「上传本地图片」',
  // 入库选图：分辨率与大图预览
  'archive.resolution': '{width}×{height}',
  'archive.resolutionChecking': '读取中…',
  'archive.resolutionUnknown': '分辨率未知',
  'archive.imageZoom': '放大查看原图',
  'archive.preview.title': '封面大图预览',
  'archive.preview.hint': '滚轮缩放 · 拖拽移动',
  'archive.preview.loading': '正在加载原图…',
  'archive.preview.loadFailed': '原图加载失败',
  'archive.preview.retry': '重试',
  'archive.preview.zoomIn': '放大',
  'archive.preview.zoomOut': '缩小',
  'archive.preview.fit': '适应窗口',
  'archive.preview.close': '关闭',
  'archive.priceCNY': '国内价格 (CNY)',
  'archive.priceUSD': '国际价格 (USD)',
  'archive.stockLocation': '库存位置',
  'archive.stockLocationHint': '填写库存位置',
  'archive.copy': '复制信息',
  'archive.copied': '已复制',
  'archive.cancel': '取消',
  'archive.confirm': '确认入库',
  'archive.submitting': '入库中...',
  'archive.loadingRecord': '正在读取已有记录...',
  'archive.invalidPrice': '价格需填写非负数字',
  'archive.unconfigured': '请先在设置中启用并配置飞书多维表格，再入库',
  'archive.failed': '入库失败，请稍后重试',
  'summary.priceCNY': '国内价格',
  'summary.priceUSD': '国际价格',
  'summary.stockLocation': '库存位置',

  // Detail modal
  'detail.catalogNumber': '目录号',
  'detail.album': '专辑',
  'detail.artist': '艺术家',
  'detail.source': '来源: {platform}',
  'detail.label': '厂牌',
  'detail.format': '格式',
  'detail.country': '国家',
  'detail.released': '发行',
  'detail.genre': '类型',
  'detail.copy': '复制信息',
  'detail.copied': '已复制',
  'detail.close': '关闭',
  'detail.smartMissing': '缺失: {fields}',

  // Platform detail panel (per-platform Feishu detail table mirror)
  'platformDetail.toggle': '平台详情',
  'platformDetail.catalog': '目录号：{catalog}',
  'platformDetail.empty': '暂无平台详情数据（该结果没有可显示的原始明细，或来自旧缓存）',
  'platformDetail.moreRows': '仅显示前 {max} 条，还有 {count} 条未显示',

  // 上架页
  'tab.listing': '上架',
  'listing.title': '上架',
  'listing.archiveTitle': '归档商品',
  'listing.searchPlaceholder': '搜索目录号 / 专辑 / 艺术家',
  'listing.refresh': '刷新',
  'listing.archive.lastUpdated': '上次更新 {time}',
  'listing.archive.stale': '数据已过期，正在更新',
  'listing.archive.refreshing': '正在后台刷新…',
  'listing.archive.refreshFailed': '刷新失败，仍显示上次数据：{message}',
  'listing.archive.refreshPending': '飞书写入进行中，稍后自动更新',
  'listing.detail.loading': '详情正在加载…',
  'listing.detail.unavailable': '详情加载失败，部分内容暂不可用',
  'listing.manageAccounts': '账号管理',
  'listing.loading': '正在读取飞书归档…',
  'listing.empty': '没有找到归档商品',
  'listing.unconfigured': '请先在设置中启用并配置「飞书多维表格」，搜索过的商品才会出现在这里。',
  'listing.loadFailed': '读取飞书归档失败：{message}',
  'listing.retry': '重试',
  'listing.count': '共 {count} 个商品',
  'listing.onlyUnlisted': '仅显示未上架',
  'listing.time.title': '最后更新时间',
  'listing.time.from': '起始更新时间',
  'listing.time.to': '结束更新时间',
  'listing.publish': '上架',
  'listing.selectAccount': '选择 / 切换上架账号',
  'listing.openProductPage': '打开当前商品发布页',
  'listing.noAccounts': '还没有配置账号，请先点「账号管理」添加淘宝 / 闲鱼 / Discogs 账号',
  'listing.listed.mark': '已上架',
  'listing.listed.undo': '取消已上架',
  'listing.listed.badge': '已上架',
  'listing.listed.done': '已标记为上架，并同步到飞书汇总表',
  'listing.listed.undone': '已取消上架标记',
  'listing.listed.failed': '同步上架状态失败',
  'listing.listed.noNext': '已标记上架；后面没有未上架商品了',
  'listing.prev': '上一张',
  'listing.next': '下一张',
  'listing.backToList': '返回列表',
  'listing.currency.usd': 'USD',
  'listing.currency.cny': 'CNY',

  // 左侧商品详情
  'listing.detail.title': '商品信息',
  'listing.detail.copyTitle': '复制标题',
  'listing.detail.copyDetail': '复制详情',
  'listing.detail.copied': '已复制',
  // 封面自动填入进度（左下角浮层，阶段式百分比）
  'listing.cover.progress.title': '封面自动填入进度',
  'listing.cover.progress.start': '已拦截上传，正在准备封面…',
  'listing.cover.progress.downloading': '正在获取封面原图…',
  'listing.cover.progress.attachment': '正在读取封面附件…',
  'listing.cover.progress.injecting': '正在填入上传控件…',
  'listing.cover.progress.done': '封面已填入',
  'listing.cover.progress.error': '封面获取失败，请手动选择图片',
  'listing.cover.progress.noCover': '未找到封面，请手动选择图片',
  'listing.detail.clickToCopy': '点击复制',
  'listing.detail.empty': '暂无数据',
  'listing.detail.failed': '操作失败：{message}',
  'listing.detail.price': '参考价格',
  'listing.detail.priceCNY': '国内价格',
  'listing.detail.priceUSD': '国际价格',
  'listing.detail.noPrice': '暂无价格',
  'listing.detail.fields': '专辑信息',

  // 右侧内嵌浏览器
  'listing.browser.back': '后退',
  'listing.browser.forward': '前进',
  'listing.browser.reload': '刷新',
  'listing.browser.open': '打开',
  'listing.browser.newTab': '＋ 新标签',
  'listing.browser.closeTab': '关闭标签',
  'listing.browser.addressPlaceholder': '输入淘宝 / 闲鱼地址后回车',
  'listing.browser.empty': '在左侧选择账号后，这里会打开该账号独立的发布页与标签页',
  'listing.browser.blocked': '提示：{message}',

  // 账号管理
  'listing.accounts.title': '上架账号',
  'listing.accounts.desc': '只保存备注名与发布页地址；登录状态保存在各自的独立会话里，不会写入设置备份。',
  'listing.accounts.platform': '平台',
  'listing.accounts.label': '备注名',
  'listing.accounts.publishUrl': '发布页地址',
  'listing.accounts.add': '添加',
  'listing.accounts.save': '保存',
  'listing.accounts.saveEdit': '保存修改',
  'listing.accounts.cancelEdit': '取消',
  'listing.accounts.edit': '编辑',
  'listing.accounts.invalidUrl': '发布页地址必须是淘宝 / 闲鱼 / Discogs 相关网址',
  'listing.accounts.sessionCleared': '已清除该账号的登录态',
  'listing.accounts.delete': '删除',
  'listing.accounts.clearSession': '清除登录态',
  'listing.accounts.taobao': '淘宝',
  'listing.accounts.xianyu': '闲鱼',
  'listing.accounts.discogs': 'Discogs',
  'listing.discogs.noRelease': '未找到该商品的 Discogs 发行页链接，已打开账号默认地址',
  'listing.accounts.empty': '暂无账号',
  'listing.accounts.saved': '已保存',
  'listing.accounts.close': '关闭',

  // Taobao manual verification dialog
  'taobaoRisk.title.login': '登录淘宝账号',
  'taobaoRisk.title.challenge': '淘宝搜索需要验证',
  'taobaoRisk.desc.login': '淘宝拍立淘使用独立的本地会话分区，首次使用请在右侧页面扫码登录。登录成功后会自动关闭本窗口并继续搜索。',
  'taobaoRisk.desc.challenge': '淘宝触发了滑块或安全验证，请在右侧页面手动完成。检测到正常搜索结果后会自动关闭本窗口并恢复队列。',
  'taobaoRisk.verifying': '正在确认验证结果…',
  'taobaoRisk.cancel': '跳过本次搜索'
}

export type TranslationKey = keyof typeof zh

interface I18nContextValue {
  t: (key: TranslationKey, params?: Params) => string
}

const I18nContext = createContext<I18nContextValue | null>(null)

/**
 * The UI is Chinese-only: the appearance settings section (which used to hold
 * the language switch) was removed, so `t` always reads the zh table.
 */
export function I18nProvider({ children }: { children: ReactNode }) {
  const t = useCallback((key: TranslationKey, params?: Params) => {
    let text = zh[key] ?? key
    if (params) {
      for (const [name, value] of Object.entries(params)) {
        text = text.replaceAll(`{${name}}`, String(value))
      }
    }
    return text
  }, [])

  const value = useMemo(() => ({ t }), [t])

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext)
  if (!ctx) {
    throw new Error('useI18n must be used within an I18nProvider')
  }
  return ctx
}

/**
 * StatsService 的展示常量与 Redis key 命名空间工具（纯数据，无依赖）。
 * 从 StatsService.js 顶部抽出，便于集中维护；StatsService re-export GAME_LABEL 保持兼容。
 */

/** 命名空间展示元信息 */
const NS_META = [
  {ns: 'Yz:count', label: '消息计数', owner: '云崽核心', desc: '按天记录的收/发消息量，是群与用户活跃度的基础数据'},
  {ns: 'miao:rank', label: '排行数据', owner: 'miao-plugin', desc: '米游社面板角色排行，含 @chatroom 群内排行榜'},
  {ns: 'miao:profile', label: '玩家档案', owner: 'miao-plugin', desc: '米游社玩家信息快照，按游戏分区'},
  {ns: 'Yz:cache', label: 'API 缓存', owner: '云崽核心', desc: '米游社接口查询结果缓存，按游戏分区'},
  {ns: 'CHATGPT', label: 'AI 会话', owner: 'ChatGPT 插件', desc: '大模型对话上下文与配置索引'},
  {ns: 'Yz:GMx', label: '群日总计', owner: '群管增强', desc: '群消息日汇总，用于活跃统计'},
  {ns: 'MysAPI', label: '米游社接口', owner: 'MysAPI 层', desc: 'Cookie / 设备指纹等接口态数据'},
  {ns: 'Yz:group_id', label: '群映射', owner: '云崽核心', desc: '用户与群/会话的关联关系'},
  {ns: 'Yz:GM', label: '活跃榜', owner: '群管增强', desc: '群成员活跃度排行（日/周/月/年）'},
  {ns: 'ark-plugin', label: '崩铁深渊', owner: 'ark-plugin', desc: '深渊战绩与排名'},
  {ns: 'ZZZ', label: '绝区零面板', owner: 'ZZZ-Plugin', desc: '绝区零角色面板缓存'},
  {ns: 'deepseekJS', label: '角色扮演', owner: 'DeepSeek 插件', desc: '群角色扮演会话状态'},
  {ns: 'deepseek', label: '角色扮演', owner: 'DeepSeek 插件', desc: '群角色扮演配置'},
  {ns: 'yenai', label: '椰奶配置', owner: 'yenai-plugin', desc: '插件合并配置缓存'},
  {ns: 'xiaoyao', label: '逍遥数据', owner: 'xiaoyao-plugin', desc: '插件业务数据'},
  {ns: 'Yz:waves', label: '鸣潮数据', owner: 'waves-plugin', desc: '鸣潮面板与抽卡数据'},
  {ns: 'Yz:wavesJs', label: '鸣潮数据', owner: 'waves-plugin', desc: '鸣潮面板与抽卡数据'},
  {ns: 'Yunzai', label: '核心运行态', owner: '云崽核心', desc: '运行时状态标记'},
  {ns: 'Yz:other', label: '其他核心数据', owner: '云崽核心', desc: '核心杂项运行数据'},
]

/**
 * 把 Redis key 归并成命名空间（两级为主）
 * Yz:count:send:msg:...  ->  Yz:count
 * miao:rank:group-...    ->  miao:rank
 * CHATGPT:MESSAGE:xxx    ->  CHATGPT
 */
function nsOf(key) {
  const p = key.split(':')
  const head = p[0]
  if (head === 'miao') return p.length >= 2 ? `miao:${p[1]}` : 'miao'
  if (head === 'Yz') {
    if (p.length < 2) return 'Yz'
    // waves 系列统一到一个桶
    if (p[1] === 'wavesJs') return 'Yz:wavesJs'
    return `Yz:${p[1]}`
  }
  if (head === 'Yunzai') return p.length >= 2 ? `Yunzai:${p[1]}` : 'Yunzai'
  if (head === 'CHATGPT') return 'CHATGPT'
  if (head === 'deepseekJS') return 'deepseekJS'
  if (head === 'deepseek') return 'deepseek'
  return head
}

/** 游戏代码映射 */
const GAME_LABEL = {
  gs: '原神',
  sr: '星穹铁道',
  zzz: '绝区零',
  bh3: '崩坏3',
  bh2: '崩坏2',
  wd: '未定事件簿',
}

const CACHE_TTL = {
  histogram: 3 * 60 * 1000,
  groups: 60 * 1000,
  trend: 60 * 1000,
  users: 60 * 1000,
}

export {NS_META, GAME_LABEL, CACHE_TTL, nsOf}


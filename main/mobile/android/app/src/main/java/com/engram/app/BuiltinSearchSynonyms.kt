package com.engram.app

/**
 * 搜索同义词只读内置兜底表（与 server/src/lib/searchSynonyms.ts 同口径）。
 *
 * 手机端已绑定中枢且在线时优先走中枢 `/api/search` 享受 AI 实时扩词（方案 C）；
 * 离线、未绑定或中枢不可达时由本地检索使用本表兜底，不再从用户设置读取或允许编辑。
 */
internal object BuiltinSearchSynonyms {
    private val groups: List<List<String>> = listOf(
        // 通用动作
        listOf("查询", "检索", "搜索", "查找"),
        listOf("新建", "创建", "建立", "新增"),
        listOf("修改", "更改", "变更", "调整"),
        listOf("删除", "移除", "清除", "去掉"),
        listOf("保存", "存储", "存盘", "留存"),
        listOf("启动", "开启", "启用", "开始"),
        listOf("停止", "关闭", "结束", "停用"),
        listOf("升级", "更新", "迭代", "升版"),
        listOf("部署", "上线", "发布", "投产"),
        listOf("配置", "设置", "参数", "选项"),
        listOf("测试", "检验", "验证", "校验"),
        listOf("优化", "改进", "完善", "调优"),
        listOf("分析", "解析", "剖析"),
        listOf("统计", "汇总", "合计", "总计"),
        listOf("审核", "审批", "审查", "核准"),
        listOf("申请", "申报", "报备"),
        listOf("查看", "浏览", "查阅", "阅读"),
        listOf("导出", "输出", "下载"),
        listOf("上传", "导入", "入库", "录入"),
        listOf("合并", "融合", "整合"),
        listOf("拆分", "分离", "解耦", "切分"),
        listOf("同步", "对齐", "Sync"),
        listOf("对比", "比较", "比对"),
        listOf("确认", "核实", "核对", "查证"),
        listOf("提醒", "提示", "告警"),
        listOf("恢复", "还原", "回滚"),
        listOf("备份", "存档", "留档"),
        // 程度与性质
        listOf("立刻", "马上", "立即", "即刻"),
        listOf("重要", "关键", "核心", "主要"),
        listOf("简单", "简易", "简便"),
        listOf("复杂", "繁琐", "繁杂"),
        listOf("快速", "迅速", "快捷", "高效"),
        listOf("缓慢", "迟缓", "低效"),
        listOf("可靠", "稳定", "稳健"),
        listOf("安全", "防护", "保障"),
        listOf("可用", "有效", "可行"),
        listOf("兼容", "适配", "匹配"),
        listOf("详细", "详尽", "具体"),
        listOf("完整", "齐全", "完备"),
        listOf("常见", "常用", "频繁"),
        listOf("问题", "故障", "异常", "缺陷"),
        listOf("报错", "错误", "出错"),
        listOf("原因", "缘由", "起因"),
        listOf("方法", "办法", "方式", "途径"),
        listOf("优点", "优势", "长处"),
        listOf("缺点", "不足", "劣势"),
        // 人与组织
        listOf("公司", "企业", "机构", "单位", "集团"),
        listOf("客户", "用户", "顾客"),
        listOf("员工", "职员", "同事", "同仁"),
        listOf("领导", "上级", "主管", "负责人"),
        listOf("部门", "科室", "处室", "团队"),
        listOf("股东", "出资人", "股东方"),
        listOf("供应商", "供货商", "供方"),
        listOf("合作方", "合作伙伴", "合作商"),
        // 业务与金融
        listOf("贷款", "信贷", "授信", "放款"),
        listOf("存款", "储蓄", "存入"),
        listOf("利率", "利息", "息率"),
        listOf("风控", "风险控制", "风险管理"),
        listOf("尽调", "尽职调查"),
        listOf("结算", "清算", "轧差"),
        listOf("发票", "票据", "单据"),
        listOf("税务", "税收", "纳税"),
        listOf("合规", "监管", "法规"),
        listOf("征信", "信用", "信誉"),
        listOf("担保", "保证", "保函"),
        listOf("抵押", "质押", "抵质押"),
        listOf("额度", "限额", "授信额度"),
        listOf("网点", "支行", "分行", "营业部"),
        listOf("商机", "机会", "线索"),
        listOf("合同", "协议", "契约"),
        listOf("报表", "报告", "汇报"),
        // 技术与 IT
        listOf("接口", "API"),
        listOf("服务器", "主机", "服务端", "Server"),
        listOf("客户端", "客户机", "Client"),
        listOf("数据库", "DB", "Database"),
        listOf("缓存", "暂存", "Cache"),
        listOf("队列", "任务队列", "Queue"),
        listOf("任务", "作业", "Task"),
        listOf("日志", "记录", "流水", "Log"),
        listOf("索引", "Index"),
        listOf("版本", "版次", "Version"),
        listOf("权限", "授权", "许可", "Permission"),
        listOf("密码", "口令", "Password"),
        listOf("登录", "登陆", "登入", "Login"),
        listOf("退出", "登出", "注销", "Logout"),
        listOf("证书", "凭证", "凭据"),
        listOf("密钥", "秘钥"),
        listOf("加密", "加解密", "Encrypt"),
        listOf("超时", "逾时", "Timeout"),
        listOf("重试", "重发", "Retry"),
        listOf("并发", "并行", "Concurrency"),
        listOf("延迟", "时延", "延时"),
        listOf("带宽", "流量"),
        listOf("集群", "群组", "Cluster"),
        listOf("节点", "实例", "Node"),
        listOf("依赖", "依赖性"),
        listOf("文档", "说明", "Document"),
        listOf("迁移", "搬迁", "Migrate"),
        listOf("通知", "Notification"),
    )

    fun expand(query: String): List<String> {
        val extras = linkedSetOf<String>()
        for (words in groups) {
            val hit = words.firstOrNull { query.contains(it) } ?: continue
            words.filter { it != hit }.forEach(extras::add)
        }
        return extras.toList()
    }
}

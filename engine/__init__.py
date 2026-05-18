"""
engine — 后端业务模块包

子包结构：
  engine/
    underwriting/   核保规则引擎（三层规则路由 + Skills 加载 + Demo 案例）
      rules.py      规则知识库 v2.0（核保规则加载、路由、Skills）
      cases.py      Demo 案例元信息
    wiki/           PrismWiki 知识库引擎（文件管理、图谱、问答、编译）
      routes.py     Flask Blueprint（/wiki/api/*）
      repo.py       知识仓库 CRUD
      wiki_page.py  Wiki 页面 CRUD + 搜索
      graph.py      知识图谱构建（[[wiki-links]] 解析）
      compile.py    材料编译流水线（Normalize → LLM → Wiki）
      query.py      RAG 问答引擎
      jobs.py       异步任务队列
      normalize/    材料标准化工具
"""

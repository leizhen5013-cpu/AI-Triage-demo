# 诊前通 v2 · 免费云端上线与自动更新指南（GitHub + Vercel）

> **费用：0 元** · 无需服务器、无需域名备案、无需微信审核  
> **效果**：手机微信扫码直接打开（底部原生 Tab 栏体验）；你在这里修改完代码后 `git push`，**30 秒内线上自动更新**。

---

## 第一步：把本项目推送到你的 GitHub 仓库（仅首次）

1. 在 GitHub 上新建一个仓库（比如命名 `ai-triage-puth-haidian`，公开或私有都可以）。
2. 在 Mac 终端运行（把 `<你的仓库地址>` 替换成你新建仓库的 HTTPS 地址）：

```bash
cd /Users/leizhen/Desktop/找工作/挂号/triage-v2
git init
git add .
git commit -m "init: 诊前通 v2 北医三院×海淀医院 AI 诊前助手"
git branch -M main
git remote add origin <你的仓库地址>
git push -u origin main
```

---

## 第二步：30 秒绑定 Vercel 免费上线（仅首次）

1. 打开 [https://vercel.com](https://vercel.com)，直接用 **GitHub 账号登录**。
2. 点击 **Add New → Project**，选中刚才推送的 `ai-triage-puth-haidian` 仓库，点 **Import**。
3. **关键一步（让面试官扫码直接用真 AI，不用自己填 Key！）**：
   展开 **Environment Variables（环境变量）**，填入以下 3 项（你的 Key 安全保存在服务端，前端完全不可见）：
   - `LLM_BASE_URL` = `https://open.bigmodel.cn/api/paas/v4`
   - `LLM_MODEL` = `glm-5.3-flash`
   - `LLM_API_KEY` = `你的智谱 API Key`
4. 点击 **Deploy**，等待约 20~30 秒，Vercel 就会分配一个永久免费网址（如 `https://你的项目名.vercel.app`）！

*(注：内置了单 IP 每分钟 25 次请求的限流保护，防止公开分享后被异常刷额度。)*

---

## 第三步：以后在这里修改代码，如何自动同步到线上？

以后你在这里和我一起改完任何功能、知识库或 UI，只需在终端运行一句（或直接让我帮你提交推送）：

```bash
cd /Users/leizhen/Desktop/找工作/挂号/triage-v2
git add . && git commit -m "update: 功能优化" && git push
```

Vercel 监听到推送后会自动重新构建，**约 30 秒后线上网址与手机扫码打开的页面自动变成最新版！**

---

## 第四步：放入简历与作品集

- 将 Vercel 给你的网址用任意免费二维码工具（如草料二维码）生成二维码，直接贴在简历的项目经历旁或作品集 PDF 封面。
- 面试官微信扫码后，手机端会自动呈现底部原生 Tab 导航、一键吸底生成《30 秒标准诊前摘要》与北医三院×海淀医院医联体分诊卡片。

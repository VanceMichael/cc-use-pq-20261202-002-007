# 委托食品批次台账

品牌方、代工厂和门店可以分别记录办理事实，按产品批次查到当时的委托版本、标签与出货去向。数据保存在本地 SQLite 库。本服务使用约定的办理规则、人工查验资料与合成样本，可用于联调业务流程。

## 启动

使用 Node.js 22.13 或更高版本。首次准备开发环境时按锁文件安装工具依赖。已准备的环境可直接运行：

```sh
npm run build
npm start
```

服务绑定 `127.0.0.1`，端口由 `PORT` 指定，默认 8080。数据库路径由 `COMMISSIONED_DB` 指定，默认 `var/lots.sqlite`。应将数据库及其旁文件放在服务账户私有的目录中。

通过 `COMMISSIONED_STAFF_FILE` 提供本地 JSON 数组，每条记录包含唯一的 `id`、机构编号 `org`、`role` 和至少 24 个字符的随机 `secret`，凭据由部署方生成并保管。岗位有 `registry`（登记台）、`brand`（委托方）、`plant`（生产方）、`lab`（厂内质量组）、`warehouse`（厂内库房或门店）、`regulator`（属地收件台）。属地账号的机构编号是县编号，其他岗位使用其企业或门店编号。未提供人员文件时，只开放健康检查和已有放行批次的公开追溯。

## 办理方式

所有写入走 `POST /commands/<名称>`，正文为 JSON，每条请求须带本岗位生成的 `request` 编号。重发同内容返回原回执。带 `version` 的写入基于读回的当前 `revision`。除工作日日历和报表日期外，时间字段用带毫秒的 UTC ISO 时间。查件接口以 `GET /desk/` 开头。岗位接口都需带 `Authorization: Bearer …`。

| 工作 | 写入命令和关键业务字段 | 回查 |
| --- | --- | --- |
| 登记主体与许可 | `register-party` 用 `party,type,name,address,contact,county`；`grant-permit` 用 `party,permit,categories,validFrom,validUntil`；`revoke-permit` 登记取消生效时间 `effectiveAt`；`update-contact` 变更主体地址与联系方式。 | `party/<编号>`、`compliance` |
| 委托和变更 | `propose-agreement` 指定 `agreement,plant,terms`。条款含 `product,category,brandPermit,plantPermit,validFrom,validUntil,maxUnits,metrics`。每个检验项有 `name,unit,minimum,maximum`。受托方用 `sign-agreement` 签署具体版本及 `fingerprint`。`amend-agreement` 提交新条款，`end-agreement` 终止新批次登记。 | `agreement/<编号>`、`capacity/<签署版本>`、`relationship/<签署版本>` |
| 分别申报 | `file-report` 用 `agreementVersion,sentAt,document`，退回重报加当前 `version`；属地用 `decide-report` 登记受理或退回，`set-calendar` 给 `offsetMinutes,working,holidays`。没有配置时使用北京时间和周一至周五。首次送报后保留当次计算的截止日。 | `filings`、`county-history/<委托编号>` |
| 标签核准 | `create-artwork` 指明 `artwork,agreementVersion,brand,plant,customerContact`，两个主体对象填写 `heading,name,address`。双方用 `approve-artwork` 确认同一个指纹，可用 `retire-artwork` 停用。 | `artwork/<编号>` |
| 生产和查验 | `open-lot` 登记 `lot,agreement,agreementVersion,artwork,produced,producedAt,sources`。每个来源有 `supplier,supplierLot,material,quantityGrams`。检验用 `record-inspection`，包含 `inspection,report,collectedAt,readings`，读数采用委托规定的整数单位。实贴清点用 `check-packaging`，含 `proof,printRun,artworkFingerprint,printed,applied,retained,destroyed,witnessedAt,statement`。 | `lot/<编号>`、`sources/<供方>?lot=<来源批次>`、`work` |
| 偏差整改 | 生产方或质量组用 `report-deviation` 登记 `lot,deviation,category,observedAt,observation`。生产方以 `submit-remedy` 交 `performedAt,document,summary`。品牌方在 `review-remedy` 核对材料编号，选择 `accept` 或 `return`。整改后的放行使用相应的新检验和清点。 | `deviation/<编号>`、`deviations` |
| 放行 | 委托方用 `release-lot` 核对 `lot,inspection,inspectionFingerprint,packagingProof`，也可用 `reject-lot` 记录拒绝理由。 | `lot/<编号>`、`lot-history/<编号>?after=…&limit=…` |
| 分拨与收件 | 委托方维护 `add-receiver` 与 `suspend-receiver`；库房用 `dispatch` 指定 `dispatch,docket,receiver,lines`，每行带 `lot,qty,version`。收货方用 `sign-dispatch` 记录 `code,signedAt` 以及每行的 `lot,received,refused`。未签收且无实物处置的发货单可通过 `cancel-dispatch` 撤销。 | `dispatch/<编号>`、`receivers`、`work` |
| 隔离与召回 | 用 `hold-stock` 与 `lift-hold` 管理厂内隔离。委托方用 `raise-recall` 指定 `recall,scope,reason`。范围按 `lot`、`artwork` 或 `source`，用 `ref` 指批号或标签号；以来源召回时另填 `supplier`；范围可带 `segments`（只含这些实物段）或 `excludeSegments`（排除明确区分的未命中包装段/箱段）。厂内以 `confirm-containment` 清点未出货实物，出货件用 `file-recovery` 按发货行、位置和处置凭据记录实物（可带 `segment`；销毁早于签收且箱段不能对应时自动置 `pending_verification`）。核对全部数量后用 `close-recall` 结案。 | `recall/<编号>`、`recalls`、`activity?from=…&until=…` |
| 通知订正与联系记录 | 召回负责人用 `correct-recall`（别名 `amend-recall`、`revise-recall-scope` 等）按复核证据订正自己发出的范围：可提交完整 `scope`，或只给 `excludes/excludeSegments`（字符串或 `{segment}` 对象）叠加排除段；必带 `reason`，并以 `basis`/`document` 与 `evidence` 列表登记更正依据。原通知 `originalScope`、每一条 `recall-correction`（from/to/依据/时间/操作人）只追加保留。用 `record-recall-contact`（别名 `log-recall-contact`、`notify-recall`）登记当时发过的联系记录 `channel,target,at,content,reference`。 | `recall/<编号>`（含 `recall.corrections`、`corrections`、`contacts`）、`recalls` |
| 实物隔离移交台账 | 门店或工厂库房用 `record-isolation`（别名 `isolate-stock`、`register-isolation`）出具隔离凭证 `isolation,lot`，可关联 `dispatch` 与 `segment/box`、`units,reference,reason,at`；不关联发货单时须为本批次工厂。用 `handover-stock`（别名 `transfer-stock`、`handover`）把同一批实物沿链移交：`source` 指向上一张隔离或移交凭据，`units` 不得超过该节点未移交/未处置余额，`toOrg` 为工厂或已登记门店；`confirm-handover` 可由接收方补签收。用 `record-disposal`（别名 `file-destruction`、`confirm-destruction`）按链节点登记销毁/处置 `custody,units,action,reference,occurredAt,segment`；时序或相邻箱身份不能核实的时候记录为 `pending_verification` 且不加计，经 `verify-disposal`（别名 `verify-evidence`、`verify-recovery`，品牌或保管库房）复核后转确认。用 `void-evidence`（别名 `invalidate-evidence`、`cancel-evidence`）作废任意隔离/移交/处置/recovery/containment 凭据：记录保留并带 `voided` 标记，作废后不再加计、链上后续处置失去有效来源，进度与各通知剩余处置随之回退。 | `physical/<批次>`（别名 `custody`、`physical-ledger`、`chain`）返回同一套 `records` 与 `chains`，以及 `recall/<编号>` 中的 `settlement`（每封通知在每批次上的 `required/satisfied/pending/outstanding/accountedFor/blockers`） |

消费者可用 `GET /trace/lot/<编号>` 查已放行批次当时的标签信息与召回提示。生产、检验、分拨、申报资料通过各岗位的独立入口办理。分拨活动报表按 UTC 日和传入的左闭右开区间统计，拒收与未收到数量分别计入。召回期间无论新旧放行记录，命中的批次均停止分拨。结案保留该批次的召回提示和已确认的处置历史。

同一批货可同时被多封通知命中（如供方原料 `source` 通知与标签印错 `artwork` 通知）。限制状态按“是否仍有生效通知”计算：任一封生效通知命中，公开查询 `restricted/currentlyRestricted` 即为真、分拨即被拦截；其中一封订正范围或结案不影响另一封，`close-recall` 只结清本通知当前口径（含订正排除段）下的实物处置，不会顺带结案或解禁其他通知。品牌与门店通过 `GET /desk/recall/<编号>` 的 `settlement` 与 `GET /desk/physical/<批次>` 核对同一条“隔离凭证 → 移交单 → 处置确认”实物链上两封通知的不同进度；链上数量只在终点加计一次，重发同请求返回原回执，凭据号按保管机构去重。销毁早于运输签收且与上一凭据箱段不能明确对应（可能指向相邻箱）时，处置先为 `pending_verification`（保管待核），不计入满足范围，复核确认后才参与结案。证据作废只加 `voided` 标记、不删除原记录，作废后实际去向与各通知仍需的处置自动重算。公开批次查询另返回 `activeNotices/activeRecalls`、全部 `notices` 与 `dispositions/history`（含隔离、移交、处置、旧版 recovery 及作废/待核状态），明确当前是否仍受限以及已有哪项历史处置。

## 验证

`npm test` 使用临时数据库，覆盖双方确认、地方工作日、标签变更、整改后复检、分拨互斥、签收差异、召回恢复，以及第 007 题的双通知并行、范围订正留痕、联系记录、门店隔离→工厂移交、相邻箱待核与复核、证据作废回退、分别结案和公开追溯。`npm run accept` 在构建后走独立 HTTP 实例，执行委托、检验放行、门店签收、召回和服务重开。测试凭据在进程内临时生成。

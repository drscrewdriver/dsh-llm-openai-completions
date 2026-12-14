# @bdd-source: src/adapter/mask.ts
# @bdd-anchor: MaskRecord
# @bdd-anchor: MaskOutcome
# @bdd-anchor: withExtraInputs
# @bdd-anchor: maskUncarriableMedia
# @bdd-ladder: 0.4.25
# @bdd-hash: 5d53676c5a14

Feature: adapter/mask
  作为本仓维护者
  我需要 src/adapter/mask.ts 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】adapter/mask 的导出面与锚点一致
    Given 源码文件 "src/adapter/mask.ts" 存在于当前工作树
    And 其导出面包含 `MaskRecord`、`MaskOutcome`、`withExtraInputs`、`maskUncarriableMedia`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/adapter/mask.feature 的锚点与源码导出一一对应

  Scenario: 【现状】adapter/mask 的镜像随版本切片发布
    Given 版本阶梯把该文件安排在 0.4.25（rc 首版 0.4.25-rc.1）
    When 该版本发布
    Then 镜像与本切片同 commit 进入发布物

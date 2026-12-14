# @bdd-source: src/adapter/headers.ts
# @bdd-anchor: DYNAMIC_SOURCE_SESSION_ID
# @bdd-anchor: HeaderRule
# @bdd-anchor: ruleMatches
# @bdd-anchor: applyHeaderRules
# @bdd-ladder: 0.4.23
# @bdd-hash: c9d91fcc05c4

Feature: adapter/headers
  作为本仓维护者
  我需要 src/adapter/headers.ts 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】adapter/headers 的导出面与锚点一致
    Given 源码文件 "src/adapter/headers.ts" 存在于当前工作树
    And 其导出面包含 `DYNAMIC_SOURCE_SESSION_ID`、`HeaderRule`、`ruleMatches`、`applyHeaderRules`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/adapter/headers.feature 的锚点与源码导出一一对应

  Scenario: 【现状】adapter/headers 的镜像随版本切片发布
    Given 版本阶梯把该文件安排在 0.4.23（rc 首版 0.4.23-rc.1）
    When 该版本发布
    Then 镜像与本切片同 commit 进入发布物

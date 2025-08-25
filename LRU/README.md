

# RFC: 带存储的 LRU 缓存

## 摘要

本 RFC 提出一种客户端 **LRU (Least Recently Used)** 缓存实现，支持数据持久化到浏览器存储，并将 **元数据管理与实际值存储分离**，以实现高效且可扩展的缓存。

缓存仅管理 **键、TTL 和访问顺序**，而实际值存储在可插拔的后端（例如 CacheStorage、IndexedDB、localStorage），通过事件驱动机制进行。

核心特性包括：

1. LRU 淘汰和 TTL 支持，优化内存使用；
2. 事件驱动架构，将元数据与值存储解耦，支持灵活后端；
3. 可选持久化，支持重载后恢复键顺序和过期时间；
4. 适用于异步环境的并发安全操作；
5. 抽象设计，支持自定义后端实现和策略。

该设计适用于前端浏览器缓存、短期大数据存储，以及需要灵活替换存储后端的场景。

---

## 动机

在多标签页场景下，我们需要一种缓存机制来 **跨会话持久化数据**，并在本地存储容量有限时实现 **最近最少使用 (LRU) 淘汰策略**。

当前直接使用 `localStorage` 的方案存在以下问题：

* **没有淘汰策略**：容量超出时，旧数据不会被移除；
* **过期数据未清理**：过期条目长期存在，占用空间；
* **低频数据占用空间**：导致高频数据访问变慢。

为解决这些问题，我们引入 **LRU 缓存**，结合 **内存缓存 + Cache API**，提供以下特性：

* 支持 LRU 淘汰策略
* 支持条目 TTL (time-to-live)
* 支持异步清理过期数据
* 支持延迟批量保存元数据，减少写入频率

---

## Studio 中的更改

* 在 `utils/shared` 目录新增与缓存相关的文件
* 替换现有缓存实现，使用新的缓存方案

---

## 总体设计

三层架构：

1. **ManagedLRUCache<T>**: 管理 LRU 元数据
2. **BaseStorageLRU<T>**: 抽象类，监听 LRU 事件并触发存储操作
3. **CacheApiLRU<T>**: 使用 CacheStorage 的具体实现

核心思想：

* 缓存仅存储元数据（key、过期时间、顺序）
* 缓存操作触发事件，执行实际存储
* 存储后端可插拔（IndexedDB、localStorage、远程缓存）

---

## 数据结构

### 1. CacheEntryMeta

```ts
type OrderItem = {
  key: string;
  expiry: number | null;
};

type CacheItem<T> = {
  value: T;
};
```

### 2. LRU 元数据

* **keyOrder: string\[]** — 按访问顺序排列的键
* **innerMeta: Map\<string, CacheEntryMeta>** — key → 元数据

### 3. 持久化格式

```ts
type LRUMeta = {
  keys: string[];
  entries: Record<string, CacheEntryMeta>;
};
```

### 4. 配置选项

* **capacity**: 缓存最大容量
* **keyPrefix**: 唯一前缀，避免键冲突
* **debugMode**: 可选调试输出

---

## 核心机制 — ManagedLRUCache

### 1. LRU 淘汰

* 当超过容量时，移除 `keyOrder[0]`
* 触发 `evict` 事件，通知后端删除

### 2. TTL 检查

* `get` 操作检查过期时间，若过期则触发 `expire` 事件
* `autoCleanup` 定时器周期性清理过期键

### 3. 事件系统

* 事件类型：`get` / `set` / `delete` / `evict` / `expire` / `load` / `persist` / `clear`
* **异步安全**：通过 `setTimeout` 触发，避免死锁

### 4. 并发安全

* 使用 **MutexLock** 确保 `keyOrder` 和 `innerMeta` 修改互斥

---

## 持久化策略

* **可选**（启用 / 禁用）
* **延迟写入**（PERSIST\_DELAY\_MS），减少频繁写操作
* 仅存储元数据，不存储值

步骤：

1. 准备持久化数据
2. 通过 CacheApi 存储
3. 触发 `persist` 事件

---

## BaseStorageLRU 抽象层

将 LRU 元数据事件映射到存储动作

抽象方法：

* `setValue(key, value)`
* `getValue(key)`
* `removeValue(key, type)`
* `clearValues(keys)`

子类可实现不同存储后端。

---

## CacheApiLRU 实现

* 使用浏览器 **CacheStorage**
* 支持 JSON 对象/数组 和 字符串
* 可选 **Zod 类型校验**

---

## 性能与优势

* 元数据占用极小内存
* LRU + TTL + 持久化 避免内存泄漏
* 事件驱动设计，存储灵活
* 异步环境下并发安全
* 后端扩展性强

---

## 示例

```ts
const cache = new CacheApiLRU<string>(100, "myCache", { defaultTTL: 60000 });

await cache.set("key1", "value1");
const value = await cache.get("key1"); // "value1"
await cache.delete("key1");
await cache.clear();
```

---

## 实现注意事项

兼容现代 TypeScript 环境

### 内存使用

* O(n) 级别，仅存储键
* 存储开销：JSON 序列化增加约 20-30% 大小
* 清理操作：O(k)，其中 k 为过期条目数

### 性能特征

* `get` 操作：平均 O(1)
* `set` 操作：平均 O(1)，淘汰时 O(n)
* 清理操作：摊销到空闲时间

---

## 安全考虑

### 数据暴露

* 所有缓存数据以明文存储在 CacheStorage
* 敏感数据应在缓存前加密
* 缓存键可能在浏览器开发者工具中可见

### 存储配额

* 存储空间有限
* 大缓存可能接近浏览器限制
* 自动清理机制有助于管理存储

---

## 测试策略

**单元测试**

* 核心缓存操作（get, set, remove, has）
* TTL 和过期处理
* LRU 淘汰行为
* 存储错误场景

---

## 功能开关

我们的场景将 **率先采用该缓存 API**，并使用 **Feature Flag** 控制是否启用缓存。

---

## 发布计划

将在 **Edge flight 发布后**，与其他客户端一起发布。

---

要不要我顺便帮你加一个 **对比表格**（LRU vs localStorage），直观展示为什么要引入 LRU？

"use strict";

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// 直接复用浏览器中的同一份规则，避免服务端与客户端规则漂移。
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const match = html.match(/<script>([\s\S]*?)<\/script>/);
if (!match) throw new Error('无法从 index.html 提取游戏规则脚本');

const context = {
  console,
  setTimeout,
  clearTimeout,
  window: { addEventListener() {} },
  module: { exports: {} }
};
vm.createContext(context);
vm.runInContext(`${match[1]}\n;module.exports={
  CONFIG, INITIAL_SETUP, TILES, SPECIAL_IDS, BoardState, RuleEngine,
  AIPlayer, Game, neighborCell, hexDistance, execSlotCount
};`, context, { filename: 'index.inline.js' });

module.exports = context.module.exports;

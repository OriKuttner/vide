/**
 * php.language.ts - Enhanced PHP syntax definition with Heredoc/Nowdoc support for Monaco editor
 * Part of Vector IDE
 */

import type * as MonacoType from 'monaco-editor';
// @ts-ignore
import { language as basePhpLanguage } from 'monaco-editor/languages/definitions/php/php.js';

export function registerPhpLanguageEnhancements(monaco: typeof MonacoType): void {
	if (!basePhpLanguage || !basePhpLanguage.tokenizer || !basePhpLanguage.tokenizer.phpRoot) {
		return;
	}

	const phpRoot = [...basePhpLanguage.tokenizer.phpRoot];
	const stringRuleIndex = phpRoot.findIndex(
		(r: any) => Array.isArray(r) && r[0] instanceof RegExp && r[0].source === '"',
	);

	const heredocRules: any[] = [
		[/<<<\s*'([a-zA-Z_]\w*)'/, { token: 'string.heredoc.delimiter', next: '@phpNowdoc.$1' }],
		[/<<<\s*"([a-zA-Z_]\w*)"/, { token: 'string.heredoc.delimiter', next: '@phpHeredoc.$1' }],
		[/<<<\s*([a-zA-Z_]\w*)/, { token: 'string.heredoc.delimiter', next: '@phpHeredoc.$1' }],
	];

	if (stringRuleIndex !== -1) {
		phpRoot.splice(stringRuleIndex, 0, ...heredocRules);
	} else {
		phpRoot.unshift(...heredocRules);
	}

	const enhancedLanguage = {
		...basePhpLanguage,
		tokenizer: {
			...basePhpLanguage.tokenizer,
			phpRoot,
			phpHeredoc: [
				[
					/^\s*([a-zA-Z_]\w*)([;,)]?)/,
					{
						cases: {
							'$1==$S2': [
								{ token: 'string.heredoc.delimiter' },
								{ token: 'delimiter.php', next: '@pop' },
							],
							'@default': ['string.heredoc', 'string.heredoc'],
						},
					},
				],
				[/[^\\$]+/, 'string.heredoc'],
				[/@escapes/, 'string.escape.php'],
				[/\\./, 'string.escape.invalid.php'],
				[
					/[$a-zA-Z_]\w*/,
					{
						cases: {
							'@phpPreDefinedVariables': 'variable.predefined.php',
							'@default': 'variable.php',
						},
					},
				],
				[/./, 'string.heredoc'],
			],
			phpNowdoc: [
				[
					/^\s*([a-zA-Z_]\w*)([;,)]?)/,
					{
						cases: {
							'$1==$S2': [
								{ token: 'string.heredoc.delimiter' },
								{ token: 'delimiter.php', next: '@pop' },
							],
							'@default': ['string.heredoc', 'string.heredoc'],
						},
					},
				],
				[/[^\\']+/, 'string.heredoc'],
				[/\\./, 'string.escape.php'],
				[/./, 'string.heredoc'],
			],
		},
	};

	monaco.languages.setMonarchTokensProvider('php', enhancedLanguage);
	monaco.languages.onLanguage('php', () => {
		monaco.languages.setMonarchTokensProvider('php', enhancedLanguage);
	});
}

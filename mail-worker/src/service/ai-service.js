import emailUtils from '../utils/email-utils';
import { settingConst } from '../const/entity-const';
import { defaultModel, recordFailure, retryPaused, selectedModel } from './ai-health';

const aiService = {
	async extractCode(c, email, options = {}) {
		let stage = 'settings';
		try {
			if (!this.shouldExtractCode(options.aiCode, options.aiCodeFilter, email)) {
				console.info(options.aiCode === settingConst.aiCode.OPEN
					? '[Cloud-Mail] ai=not_selected' : '[Cloud-Mail] ai=disabled');
				return '';
			}
			const ai = c.env.ai;
			if (typeof ai?.run !== 'function') {
				console.warn('[Cloud-Mail] ai=unavailable reason=unbound');
				return '';
			}
			if (retryPaused(c.env)) {
				console.info('[Cloud-Mail] ai=unavailable reason=retired');
				return '';
			}
			stage = 'input';
			const subject = email.subject || '';
			const text = emailUtils.formatText(email.text || '');
			const htmlText = emailUtils.htmlToText(email.html || '');
			const body = (htmlText || text).slice(0, 6000);

			if (!subject && !body) {
				console.info('[Cloud-Mail] ai=empty_message');
				return '';
			}

			stage = 'provider';
			const model = selectedModel(c.env);
			const result = await ai.run(model, {
				messages: [
					{
						role: 'system',
						content: 'You extract verification codes from emails. Return only JSON like {"code":"12345678"} or {"code":""}. The code must be 8 characters or fewer and must not contain spaces. If the code is longer than 8 characters or contains spaces, return {"code":""}. Do not explain.'
					},
					{
						role: 'user',
						content: `Subject: ${subject}\n\n${body}`
					}
				],
				temperature: 0,
				...(model === defaultModel ? {
					response_format: { type: 'json_object' },
					chat_template_kwargs: { enable_thinking: false },
					max_completion_tokens: 64
				} : { max_tokens: 32 })
			});

			stage = 'response';
			// Workers AI's current chat-completions models return choices; older
			// models return response. Some structured-output models return an object.
			const choice = result?.choices?.[0]?.message?.content;
			const content = typeof result === 'string' ? result :
				(typeof choice === 'string' && choice.trim() ? choice : result?.response ?? '');
			const json = typeof content === 'string' ? JSON.parse(content) : content;
			console.info('[Cloud-Mail] ai=responded');
			if (!json || typeof json.code !== 'string') {
				return '';
			}

			if (json.code.length > 8 || /\s/.test(json.code)) {
				return '';
			}

			return json.code;
		} catch (e) {
			recordFailure(c.env, e, stage);
			return '';
		}
	},

	shouldExtractCode(aiCode, aiCodeFilterStr, email) {
		if (aiCode !== settingConst.aiCode.OPEN) {
			return false;
		}

		const filterList = aiCodeFilterStr ? aiCodeFilterStr.split(',').map(item => item.trim().toLowerCase()).filter(Boolean) : [];

		if (filterList.length === 0) {
			return true;
		}

		const fromEmail = (email.from?.address || '').trim().toLowerCase();
		const fromDomain = emailUtils.getDomain(fromEmail).toLowerCase();

		return filterList.some(item => item === fromEmail || item === fromDomain);
	}
};

export default aiService;

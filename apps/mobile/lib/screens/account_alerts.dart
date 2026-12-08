import 'package:flutter/material.dart';

import '../services/account_alert_service.dart';
import '../services/account_service.dart';

/// Manage account profit alerts (push when ROI / PnL reaches a threshold).
/// Windows are UTC calendar periods (day / month / year); default is month.
class AccountAlertsScreen extends StatefulWidget {
  const AccountAlertsScreen({super.key});

  @override
  State<AccountAlertsScreen> createState() => _AccountAlertsScreenState();
}

class _AccountAlertsScreenState extends State<AccountAlertsScreen> {
  final _alerts = AccountAlertService.instance;
  final _thresholdController = TextEditingController();
  final _cooldownController = TextEditingController();

  List<AccountAlertRule> _rules = [];
  List<ExchangeAccount> _accounts = [];
  bool _loading = true;
  bool _saving = false;

  String _metric = 'roi';
  String _direction = 'up';
  String _window = 'month'; // default: month
  int? _accountId; // null => all accounts

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _thresholdController.dispose();
    _cooldownController.dispose();
    super.dispose();
  }

  void _toast(String msg) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(msg)));
  }

  Future<void> _load() async {
    setState(() => _loading = true);
    try {
      final rules = await _alerts.list();
      final accounts = await AccountService.instance.getAccounts();
      if (!mounted) return;
      setState(() {
        _rules = rules;
        _accounts = accounts;
      });
    } catch (_) {
      _toast('Failed to load alerts');
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _add() async {
    final value = double.tryParse(_thresholdController.text.trim());
    if (value == null) {
      _toast('Enter a valid threshold');
      return;
    }
    setState(() => _saving = true);
    try {
      final ok = await _alerts.create(
        metric: _metric,
        direction: _direction,
        threshold: value,
        window: _window,
        accountInfoId: _accountId,
        cooldownMin: int.tryParse(_cooldownController.text.trim()),
      );
      if (!ok) {
        _toast('Failed to save alert');
      } else {
        _thresholdController.clear();
        _cooldownController.clear();
        await _load();
      }
    } catch (_) {
      _toast('Failed to save alert');
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  Future<void> _toggle(AccountAlertRule r, bool enabled) async {
    try {
      final ok = await _alerts.setEnabled(r.id, enabled);
      if (!ok) _toast('Failed to update alert');
    } catch (_) {
      _toast('Failed to update alert');
    }
    await _load();
  }

  Future<void> _remove(AccountAlertRule r) async {
    try {
      final ok = await _alerts.delete(r.id);
      if (!ok) _toast('Failed to delete alert');
    } catch (_) {
      _toast('Failed to delete alert');
    }
    await _load();
  }

  String _describe(AccountAlertRule r) {
    final who = r.accountInfoId == null
        ? 'All accounts'
        : _accounts
                  .where((a) => a.id == r.accountInfoId)
                  .map((a) => a.exchange)
                  .firstOrNull ??
              '#${r.accountInfoId}';
    final win = {'day': 'Daily', 'month': 'Monthly', 'year': 'Yearly'}[r.window] ??
        r.window;
    final metric = r.metric == 'roi' ? 'ROI' : 'PnL';
    final dir = r.direction == 'up' ? 'rises to' : 'falls to';
    final value = r.metric == 'roi' ? '${r.threshold}%' : '${r.threshold}';
    final repeat = r.cooldownMin == null ? '' : ' · repeat every ${r.cooldownMin} min';
    return '$who · $win · $metric $dir $value$repeat';
  }

  Widget _dropdown<T>({
    required String label,
    required T value,
    required List<DropdownMenuItem<T>> items,
    required ValueChanged<T?> onChanged,
  }) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: InputDecorator(
        decoration: InputDecoration(
          labelText: label,
          border: const OutlineInputBorder(),
          contentPadding: const EdgeInsets.symmetric(horizontal: 12),
        ),
        child: DropdownButtonHideUnderline(
          child: DropdownButton<T>(
            isExpanded: true,
            value: value,
            items: items,
            onChanged: onChanged,
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        title: const Text('Profit alerts'),
        centerTitle: true,
        elevation: 0,
        surfaceTintColor: Colors.transparent,
        backgroundColor: Theme.of(context).scaffoldBackgroundColor,
      ),
      body: _loading
          ? const Center(child: CircularProgressIndicator())
          : ListView(
              padding: const EdgeInsets.all(16),
              children: [
                Text(
                  'Get a push when your account ROI or PnL reaches a '
                  'threshold. Periods follow UTC calendar day / month / year; '
                  'deposits and withdrawals are excluded. Enter the '
                  'size of the move: falls to 25% means ROI <= -25%.',
                  style: Theme.of(context).textTheme.bodySmall?.copyWith(
                    color: Theme.of(context).hintColor,
                  ),
                ),
                const SizedBox(height: 16),
                _dropdown<int?>(
                  label: 'Account',
                  value: _accountId,
                  items: [
                    const DropdownMenuItem<int?>(
                      value: null,
                      child: Text('All accounts'),
                    ),
                    ..._accounts
                        .where((a) => a.id != null)
                        .map(
                          (a) => DropdownMenuItem<int?>(
                            value: a.id,
                            child: Text(a.exchange),
                          ),
                        ),
                  ],
                  onChanged: (v) => setState(() => _accountId = v),
                ),
                _dropdown<String>(
                  label: 'Period (UTC)',
                  value: _window,
                  items: const [
                    DropdownMenuItem(value: 'day', child: Text('Daily')),
                    DropdownMenuItem(value: 'month', child: Text('Monthly')),
                    DropdownMenuItem(value: 'year', child: Text('Yearly')),
                  ],
                  onChanged: (v) => setState(() => _window = v ?? 'month'),
                ),
                _dropdown<String>(
                  label: 'Metric',
                  value: _metric,
                  items: const [
                    DropdownMenuItem(value: 'roi', child: Text('ROI (%)')),
                    DropdownMenuItem(value: 'pnl', child: Text('PnL (amount)')),
                  ],
                  onChanged: (v) => setState(() => _metric = v ?? 'roi'),
                ),
                _dropdown<String>(
                  label: 'Trigger',
                  value: _direction,
                  items: const [
                    DropdownMenuItem(value: 'up', child: Text('Rises to')),
                    DropdownMenuItem(value: 'down', child: Text('Falls to')),
                  ],
                  onChanged: (v) => setState(() => _direction = v ?? 'up'),
                ),
                Padding(
                  padding: const EdgeInsets.only(bottom: 12),
                  child: TextField(
                    controller: _thresholdController,
                    keyboardType: const TextInputType.numberWithOptions(
                      decimal: true,
                      signed: true,
                    ),
                    decoration: InputDecoration(
                      labelText: _metric == 'roi'
                          ? 'Threshold (%)'
                          : 'Threshold (amount)',
                      border: const OutlineInputBorder(),
                    ),
                  ),
                ),
                Padding(
                  padding: const EdgeInsets.only(bottom: 12),
                  child: TextField(
                    controller: _cooldownController,
                    keyboardType: TextInputType.number,
                    decoration: const InputDecoration(
                      labelText: 'Repeat cooldown (minutes, optional)',
                      helperText: 'Empty = notify once per period',
                      border: OutlineInputBorder(),
                    ),
                  ),
                ),
                FilledButton(
                  onPressed: _saving ? null : _add,
                  child: const Text('Add alert'),
                ),
                const SizedBox(height: 24),
                if (_rules.isEmpty)
                  Text(
                    'No alerts yet.',
                    style: Theme.of(context).textTheme.bodyMedium,
                  )
                else
                  ..._rules.map(
                    (r) => Card(
                      child: ListTile(
                        title: Text(_describe(r)),
                        leading: Switch(
                          value: r.enabled,
                          onChanged: (v) => _toggle(r, v),
                        ),
                        trailing: IconButton(
                          icon: const Icon(Icons.delete_outline),
                          onPressed: () => _remove(r),
                        ),
                      ),
                    ),
                  ),
              ],
            ),
    );
  }
}

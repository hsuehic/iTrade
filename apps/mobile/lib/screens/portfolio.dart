import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_screenutil/flutter_screenutil.dart';
import '../models/portfolio.dart';
import '../services/portfolio_service.dart';
import '../services/account_service.dart';
import '../services/notification.dart';
import '../services/api_client.dart';
import '../services/auth_service.dart';
import '../services/preference.dart';
import '../services/order_service.dart';
import '../models/order.dart';
import '../utils/responsive_layout.dart';
import '../widgets/quick_menu_drawer.dart';
import '../widgets/portfolio/portfolio_summary_card.dart';
import '../widgets/portfolio/asset_allocation_chart.dart';
import '../widgets/portfolio/balance_history_chart.dart';
import '../widgets/portfolio/pnl_bar_chart.dart';
import '../widgets/portfolio/positions_list.dart';
import '../widgets/portfolio/margin_adjust_sheet.dart';
import '../widgets/portfolio/assets_list.dart';
import '../widgets/portfolio/exchange_filter.dart';
import '../widgets/copy_text.dart';
import 'exchange_onboarding_wizard.dart';

/// Professional portfolio screen with real API data.
class PortfolioScreen extends StatefulWidget {
  const PortfolioScreen({super.key});

  @override
  State<PortfolioScreen> createState() => _PortfolioScreenState();
}

class _PortfolioScreenState extends State<PortfolioScreen>
    with AutomaticKeepAliveClientMixin, TickerProviderStateMixin {
  @override
  bool get wantKeepAlive => true;

  // Data
  PortfolioData _portfolioData = PortfolioData.empty();
  PositionsData _positionsData = PositionsData.empty();
  PnLData _pnlData = PnLData.empty();
  AccountSummary _accountSummary = AccountSummary.empty();
  int _orderCount = 0;

  // State
  bool _isRefreshing = false;
  bool _isInitialLoad = true;
  bool _isInitialLoading = false;
  bool _isUpdatingExchange = false;
  bool _isUpdatingBalancePeriod = false;
  bool _signingOut = false;
  bool _headerElevated = false;
  String? _error;
  String _selectedExchange = 'all';
  String _balanceChangePeriod = '1d';
  String? _selectedAsset;
  int _selectedTab = 0; // 0: Holdings, 1: Positions
  final AuthService _authService = AuthService.instance;
  final AccountService _accountService = AccountService.instance;
  late final ScrollController _scrollController;

  // Store all available exchanges (not affected by filtering)
  List<String> _allExchanges = [];

  // Animation
  late TabController _tabController;

  // Subscriptions
  StreamSubscription<PortfolioData>? _portfolioSubscription;
  StreamSubscription<List<Position>>? _positionsSubscription;

  bool _isAccountStatusLoading = false;
  bool? _hasActiveAccount;

  // Exchange-account onboarding (mirrors the web dashboard wizard).
  // null = unknown while loading; false = no linked accounts at all.
  bool? _hasAnyAccount;
  bool _onboardingDismissed = false;
  // Auto-show the wizard at most once per screen lifetime (never nag on
  // every rebuild / pull-to-refresh).
  bool _onboardingAutoShown = false;
  // The banner is persistent (survives restarts via the dismiss flag) but
  // can be hidden for the current session.
  bool _onboardingBannerHiddenForSession = false;

  String _normalizeExchange(String exchange) {
    return exchange.trim().toLowerCase();
  }

  List<PortfolioAsset> _assetsForSelectedExchange() {
    if (_selectedExchange == 'all') {
      return _portfolioData.assets;
    }

    if (_portfolioData.assetsByExchange.containsKey(_selectedExchange)) {
      return _portfolioData.assetsByExchange[_selectedExchange] ?? [];
    }

    final matchingKey = _portfolioData.assetsByExchange.keys.firstWhere(
      (key) => key.toLowerCase() == _selectedExchange,
      orElse: () => '',
    );

    if (matchingKey.isNotEmpty) {
      return _portfolioData.assetsByExchange[matchingKey] ?? [];
    }

    return _portfolioData.assets
        .where((asset) => asset.exchange.toLowerCase() == _selectedExchange)
        .toList();
  }

  PortfolioData _buildPortfolioViewData(List<PortfolioAsset> assets) {
    final totalValue = assets.fold(
      0.0,
      (sum, asset) => sum + (asset.estimatedValue ?? 0),
    );
    final uniqueAssets = assets.map((asset) => asset.asset).toSet().length;
    final exchanges = assets
        .map((asset) => asset.exchange.toLowerCase())
        .toSet()
        .toList();

    final Map<String, _AggregatedTotals> aggregatedMap = {};
    for (final asset in assets) {
      final key = asset.asset;
      final totals = aggregatedMap.putIfAbsent(key, () => _AggregatedTotals());
      totals.free += asset.free;
      totals.locked += asset.locked;
      totals.quantity += asset.total;
      totals.value += asset.estimatedValue ?? 0;
    }

    final aggregatedAssets = aggregatedMap.entries.map((entry) {
      final totals = entry.value;
      final percentage = totalValue > 0
          ? (totals.value / totalValue) * 100
          : 0.0;
      return AggregatedAsset(
        asset: entry.key,
        free: totals.free,
        locked: totals.locked,
        total: totals.value,
        percentage: percentage,
      );
    }).toList();

    return PortfolioData(
      summary: AssetsSummary(
        totalAssets: assets.length,
        uniqueAssets: uniqueAssets,
        totalValue: totalValue,
        exchanges: exchanges,
      ),
      assets: assets,
      assetsByExchange: _portfolioData.assetsByExchange,
      aggregatedAssets: aggregatedAssets,
      timestamp: DateTime.now(),
    );
  }

  @override
  void initState() {
    super.initState();
    _scrollController = ScrollController()..addListener(_handleScroll);
    _tabController = TabController(length: 2, vsync: this);
    _tabController.addListener(() {
      if (!_tabController.indexIsChanging) {
        setState(() {
          _selectedTab = _tabController.index;
        });
      }
    });
    _loadData();
    _initOnboardingState();
    _setupStreams();
  }

  @override
  void dispose() {
    _scrollController.dispose();
    _tabController.dispose();
    _portfolioSubscription?.cancel();
    _positionsSubscription?.cancel();
    PortfolioService.instance.stopAutoRefresh();
    super.dispose();
  }

  void _setupStreams() {
    _portfolioSubscription = PortfolioService.instance.portfolioStream.listen((
      data,
    ) {
      if (mounted) {
        setState(() {
          _portfolioData = data;
        });
      }
    });

    _positionsSubscription = PortfolioService.instance.positionsStream.listen((
      positions,
    ) {
      if (mounted) {
        setState(() {
          _positionsData = PositionsData(
            positions: positions,
            summary: _positionsData.summary,
          );
        });
      }
    });
  }

  Future<void> _loadData() async {
    if (!ApiClient.instance.isInitialized) {
      setState(() {
        _error = 'API client not initialized. Please login first.';
        _isUpdatingExchange = false;
      });
      return;
    }

    setState(() {
      _isInitialLoading = _isInitialLoad;
      _error = null;
    });

    try {
      // First, fetch all exchanges if we don't have them yet
      if (_allExchanges.isEmpty) {
        final allData = await PortfolioService.instance.fetchPortfolioAssets(
          exchange: 'all',
        );
        final normalizedExchanges = <String>{};
        for (final exchange in allData.summary.exchanges) {
          normalizedExchanges.add(_normalizeExchange(exchange));
        }
        _allExchanges = normalizedExchanges.toList();
      }

      // Then fetch filtered data
      final results = await Future.wait([
        PortfolioService.instance.fetchPortfolioAssets(
          exchange: _selectedExchange,
        ),
        PortfolioService.instance.fetchPositions(
          exchange: _selectedExchange == 'all' ? null : _selectedExchange,
        ),
        PortfolioService.instance.fetchPnL(),
        PortfolioService.instance.fetchAccountSummary(
          exchange: _selectedExchange,
          period: _balanceChangePeriod,
        ),
        OrderService.instance.getPaginatedOrders(
          exchange: _selectedExchange == 'all' ? null : _selectedExchange,
          pageSize: 1, // We only need the total count
        ),
      ]);

      if (mounted) {
        setState(() {
          _portfolioData = results[0] as PortfolioData;
          _positionsData = results[1] as PositionsData;
          _pnlData = results[2] as PnLData;
          _accountSummary = results[3] as AccountSummary;
          _orderCount = (results[4] as PaginatedOrders?)?.total ?? 0;
          _isInitialLoad = false;
          _isInitialLoading = false;
          _isUpdatingExchange = false;
        });

        // Start auto-refresh after initial load
        PortfolioService.instance.startAutoRefresh(exchange: _selectedExchange);
      }
    } catch (e) {
      if (mounted) {
        setState(() {
          _error = e.toString();
          _isInitialLoading = false;
          _isUpdatingExchange = false;
        });
      }
    }
  }

  /// Loads the persisted onboarding dismiss flag first (so the auto-show
  /// decision never races the account fetch), then loads account status.
  Future<void> _initOnboardingState() async {
    final dismissed = await Preference.isExchangeOnboardingDismissed();
    if (!mounted) return;
    setState(() => _onboardingDismissed = dismissed);
    await _loadAccountStatus();
  }

  Future<void> _loadAccountStatus() async {
    if (_isAccountStatusLoading) return;
    setState(() {
      _isAccountStatusLoading = true;
    });

    try {
      final accounts = await _accountService.getAccounts();
      final hasActiveAccount = accounts.any((account) => account.isActive);
      final hasAnyAccount = accounts.isNotEmpty;
      if (mounted) {
        setState(() {
          _hasActiveAccount = hasActiveAccount;
          _hasAnyAccount = hasAnyAccount;
        });
        _maybeAutoShowOnboardingWizard();
      }
    } catch (_) {
      if (mounted) {
        setState(() {
          _hasActiveAccount = true;
          // Fail open — never nag on API errors.
          _hasAnyAccount = true;
        });
      }
    } finally {
      if (mounted) {
        setState(() {
          _isAccountStatusLoading = false;
        });
      }
    }
  }

  /// Shows the onboarding wizard once per screen lifetime when the user is
  /// logged in, has no linked exchange accounts, and hasn't dismissed it.
  void _maybeAutoShowOnboardingWizard() {
    if (_onboardingAutoShown) return;
    if (!ApiClient.instance.isInitialized) return;
    if (_hasAnyAccount != false) return;
    if (_onboardingDismissed) return;
    _onboardingAutoShown = true;
    _showOnboardingWizard();
  }

  /// Opens the exchange onboarding wizard as a modal overlay (the portfolio
  /// layout itself is untouched underneath it).
  Future<void> _showOnboardingWizard() async {
    if (!mounted) return;
    final result = await ExchangeOnboardingWizard.show(context);
    if (!mounted) return;
    switch (result) {
      case ExchangeOnboardingWizardResult.finished:
        // Reload the underlying screen (portfolio data + account status),
        // NOT a full app restart.
        _refreshData();
      case ExchangeOnboardingWizardResult.explicitlyDismissed:
        // Explicit "Skip for now" / X button — persist dismissal so the
        // banner is shown instead next time.
        await Preference.setExchangeOnboardingDismissed(true);
        if (mounted) {
          setState(() => _onboardingDismissed = true);
        }
      case ExchangeOnboardingWizardResult.barrierDismissed:
        // Accidental barrier tap / back gesture — session-only. Do NOT
        // persist the preference (a stray tap must not permanently
        // suppress the wizard); just hide the wizard/banner for the rest
        // of this screen lifetime so it doesn't immediately re-show.
        setState(() => _onboardingBannerHiddenForSession = true);
    }
  }

  Future<void> _updateBalancePeriod(String period) async {
    if (_isUpdatingBalancePeriod || _balanceChangePeriod == period) return;

    final previousPeriod = _balanceChangePeriod;
    setState(() {
      _isUpdatingBalancePeriod = true;
      _balanceChangePeriod = period;
    });

    try {
      final summary = await PortfolioService.instance.fetchAccountSummary(
        exchange: _selectedExchange,
        period: _balanceChangePeriod,
      );
      if (!mounted) return;
      setState(() {
        _accountSummary = summary;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _balanceChangePeriod = previousPeriod;
      });
    } finally {
      if (mounted) {
        setState(() => _isUpdatingBalancePeriod = false);
      }
    }
  }

  Future<void> _refreshData() async {
    if (_isRefreshing) return;

    setState(() {
      _isRefreshing = true;
    });

    try {
      await Future.wait([_loadData(), _loadAccountStatus()]);
    } finally {
      if (mounted) {
        setState(() {
          _isRefreshing = false;
        });
      }
    }
  }

  void _handleScroll() {
    if (!_scrollController.hasClients) return;
    final pixels = _scrollController.position.pixels;
    _setHeaderElevated(pixels > 4);
  }

  void _setHeaderElevated(bool elevated) {
    if (_headerElevated == elevated) return;
    setState(() => _headerElevated = elevated);
  }

  Future<void> _signOut() async {
    if (_signingOut) return;
    setState(() => _signingOut = true);
    try {
      try {
        await _authService.signOut();
        await ApiClient.instance.clearCookies();
        await Preference.remove(Preference.keySavedEmail);
        await Preference.remove(Preference.keySavedPassword);
      } catch (err) {
        // Ignore logout errors
      }
      if (!mounted) return;
      Navigator.of(context).pushNamedAndRemoveUntil('/login', (route) => false);
    } finally {
      if (mounted) setState(() => _signingOut = false);
    }
  }

  void _onExchangeSelected(String exchange) {
    final normalizedExchange = _normalizeExchange(exchange);
    PortfolioService.instance.stopAutoRefresh();
    setState(() {
      _selectedExchange = normalizedExchange;
      _selectedAsset = null;
      _isUpdatingExchange = true;
    });
    _loadData();
  }

  Future<void> _openExchangeAccounts() async {
    await Navigator.pushNamed(context, '/exchange-accounts');
    if (mounted) {
      _loadAccountStatus();
      _loadData();
    }
  }

  @override
  Widget build(BuildContext context) {
    super.build(context);
    final theme = Theme.of(context);
    final isDark = theme.brightness == Brightness.dark;
    final backgroundColor = isDark
        ? const Color(0xFF0D1117)
        : const Color(0xFFF5F7FA);
    final headerIsDark = isDark;
    final statusBarColor = _headerElevated && !headerIsDark
        ? Colors.white
        : backgroundColor;
    final statusBarBrightness = headerIsDark
        ? Brightness.dark
        : Brightness.light;
    final statusBarIconBrightness = headerIsDark
        ? Brightness.light
        : Brightness.dark;

    return AnnotatedRegion<SystemUiOverlayStyle>(
      value: SystemUiOverlayStyle(
        statusBarColor: statusBarColor,
        statusBarBrightness: statusBarBrightness,
        statusBarIconBrightness: statusBarIconBrightness,
      ),
      child: Scaffold(
        backgroundColor: backgroundColor,
        body: _buildBody(context, backgroundColor),
      ),
    );
  }

  Widget _buildBody(BuildContext context, Color backgroundColor) {
    if (_error != null &&
        _portfolioData.assets.isEmpty &&
        _positionsData.positions.isEmpty) {
      return _buildErrorState(context);
    }

    final displayAssets = _assetsForSelectedExchange();
    final displayPortfolio = _buildPortfolioViewData(displayAssets);
    final balanceChangePercent = _accountSummary.balanceChange;
    final balanceBase = _accountSummary.totalBalance > 0
        ? _accountSummary.totalBalance
        : displayPortfolio.summary.totalValue;
    var balanceChangeValue = 0.0;
    if (balanceChangePercent != 0 && balanceBase > 0) {
      final previousBalance = balanceBase / (1 + balanceChangePercent / 100);
      balanceChangeValue = balanceBase - previousBalance;
    }
    final topPadding = MediaQuery.of(context).padding.top;
    final showAccountGuide =
        _hasActiveAccount == false && !_isAccountStatusLoading;
    // Onboarding banner — an overlay shown on top of the normal portfolio
    // layout when the wizard was dismissed and no accounts are linked.
    final showOnboardingBanner =
        _hasAnyAccount == false &&
        _onboardingDismissed &&
        !_onboardingBannerHiddenForSession;

    return Stack(
      children: [
        RefreshIndicator(
          onRefresh: _refreshData,
          child: SafeArea(
            top: false,
            bottom: false,
            child: CustomScrollView(
              controller: _scrollController,
              physics: const AlwaysScrollableScrollPhysics(),
              slivers: [
                SliverPersistentHeader(
                  pinned: true,
                  delegate: _FixedHeaderDelegate(
                    height: topPadding + 56,
                    child: _buildPinnedHeader(
                      context,
                      topPadding,
                      backgroundColor,
                    ),
                  ),
                ),

                // Onboarding banner — replaces the wizard after "Skip for now".
                // The portfolio content below is unchanged (identical layout
                // with or without accounts).
                if (showOnboardingBanner)
                  SliverToBoxAdapter(
                    child: Padding(
                      padding: EdgeInsets.only(
                        top: 16,
                        left: 16.w,
                        right: 16.w,
                      ),
                      child: _buildOnboardingBanner(context),
                    ),
                  ),

                // Portfolio Summary Card (auto-refreshes via PortfolioService streams)
                SliverToBoxAdapter(
                  child: PortfolioSummaryCard(
                    portfolio: displayPortfolio,
                    pnl: _pnlData,
                    balanceChangePercent: balanceChangePercent,
                    balanceChangeValue: balanceChangeValue,
                    orderCount: _orderCount,
                    selectedBalancePeriod: _balanceChangePeriod,
                    onBalancePeriodSelected: _updateBalancePeriod,
                    totalBalance: balanceBase,
                  ),
                ),

                // Balance History Chart
                SliverToBoxAdapter(
                  child: Padding(
                    padding: EdgeInsets.only(
                      top: 16,
                      left: 16.w,
                      right: 16.w,
                    ),
                    child: BalanceHistoryChart(
                      selectedExchange: _selectedExchange,
                    ),
                  ),
                ),

                // P&L Bar Chart
                SliverToBoxAdapter(
                  child: Padding(
                    padding: EdgeInsets.only(
                      top: 16,
                      left: 16.w,
                      right: 16.w,
                    ),
                    child: PnlBarChart(
                      selectedExchange: _selectedExchange,
                    ),
                  ),
                ),

                if (showAccountGuide)
                  SliverToBoxAdapter(
                    child: Padding(
                      padding: EdgeInsets.only(
                        top: 16,
                        left: 16.w,
                        right: 16.w,
                      ),
                      child: _buildNoActiveAccountCard(context),
                    ),
                  ),

                // Exchange Filter - always use _allExchanges to keep all options visible
                if (_allExchanges.isNotEmpty)
                  SliverToBoxAdapter(
                    child: Padding(
                      padding: EdgeInsets.only(top: 16, bottom: 8),
                      child: ExchangeFilter(
                        exchanges: _allExchanges,
                        selectedExchange: _selectedExchange,
                        onExchangeSelected: _onExchangeSelected,
                      ),
                    ),
                  ),

                // Asset Allocation Chart
                SliverToBoxAdapter(
                  child: Padding(
                    padding: EdgeInsets.only(top: 16),
                    child: AssetAllocationChart(
                      assets: displayPortfolio.aggregatedAssets,
                      selectedAsset: _selectedAsset,
                      onAssetSelected: (asset) {
                        setState(() {
                          _selectedAsset = asset;
                        });
                      },
                    ),
                  ),
                ),

                // Tab Bar
                SliverToBoxAdapter(
                  child: Padding(
                    padding: EdgeInsets.only(top: 20, left: 16.w, right: 16.w),
                    child: _buildTabBar(context),
                  ),
                ),

                // Tab Content
                SliverToBoxAdapter(
                  child: Padding(
                    padding: EdgeInsets.only(top: 12),
                    child: _selectedTab == 0
                        ? AssetsList(
                            assets: displayAssets,
                            selectedAsset: _selectedAsset,
                            onAssetTap: (asset) {
                              setState(() {
                                _selectedAsset = _selectedAsset == asset.asset
                                    ? null
                                    : asset.asset;
                              });
                            },
                          )
                        : PositionsList(
                            positions: _positionsData.positions,
                            selectedExchange: _selectedExchange,
                            onAdjustMargin:
                                (position, isIncrease) =>
                                    showMarginAdjustSheet(
                                      context: context,
                                      position: position,
                                      isIncrease: isIncrease,
                                      onSuccess: () {
                                        ScaffoldMessenger.of(context)
                                          ..hideCurrentSnackBar()
                                          ..showSnackBar(
                                            SnackBar(
                                              content: CopyText(
                                                isIncrease
                                                    ? 'screen.portfolio.margin.increased'
                                                    : 'screen.portfolio.margin.reduced',
                                                fallback: isIncrease
                                                    ? 'Margin increased successfully'
                                                    : 'Margin reduced successfully',
                                                style: const TextStyle(
                                                  color: Colors.white,
                                                ),
                                              ),
                                              behavior: SnackBarBehavior.floating,
                                              duration: const Duration(
                                                seconds: 2,
                                              ),
                                            ),
                                          );
                                        _refreshData();
                                      },
                                    ),
                          ),
                  ),
                ),

                // Bottom padding
                SliverToBoxAdapter(child: SizedBox(height: 24)),
              ],
            ),
          ),
        ),
        if (_isUpdatingExchange ||
            _isRefreshing ||
            _isUpdatingBalancePeriod ||
            _isInitialLoading)
          Positioned(
            left: 16.w,
            right: 16.w,
            top: 8,
            child: ClipRRect(
              borderRadius: BorderRadius.circular(999),
              child: LinearProgressIndicator(
                minHeight: 3,
                backgroundColor: Theme.of(
                  context,
                ).colorScheme.primary.withValues(alpha: 0.15),
              ),
            ),
          ),
      ],
    );
  }

  Widget _buildOnboardingBanner(BuildContext context) {
    final theme = Theme.of(context);
    final isDark = theme.brightness == Brightness.dark;
    final primary = theme.colorScheme.primary;

    return Container(
      padding: EdgeInsets.fromLTRB(14.w, 12.w, 6.w, 14.w),
      decoration: BoxDecoration(
        color: primary.withValues(alpha: isDark ? 0.10 : 0.06),
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: primary.withValues(alpha: 0.35)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(Icons.link_rounded, size: 18.sp, color: primary),
              SizedBox(width: 8.w),
              Expanded(
                child: CopyText(
                  'screen.exchange_onboarding.banner.title',
                  fallback: 'Connect your exchange to get started',
                  style: theme.textTheme.titleSmall?.copyWith(
                    fontWeight: FontWeight.w700,
                    color: primary,
                  ),
                ),
              ),
              // Dismiss the banner for this session (it is persistent across
              // app restarts until an exchange account is linked).
              IconButton(
                icon: Icon(
                  Icons.close,
                  size: 18.sp,
                  color: isDark ? Colors.white54 : Colors.black45,
                ),
                onPressed: () {
                  setState(() => _onboardingBannerHiddenForSession = true);
                },
              ),
            ],
          ),
          CopyText(
            'screen.exchange_onboarding.banner.description',
            fallback:
                "You haven't linked any exchange account yet. Add an API key to start trading.",
            style: theme.textTheme.bodySmall?.copyWith(
              height: 1.45,
              color: isDark ? Colors.white70 : Colors.black54,
            ),
          ),
          SizedBox(height: 12.w),
          Row(
            children: [
              Expanded(
                child: ElevatedButton.icon(
                  onPressed: _showOnboardingWizard,
                  icon: Icon(Icons.add_rounded, size: 16.sp),
                  label: CopyText(
                    'screen.exchange_onboarding.banner.action',
                    fallback: 'Start Setup',
                    style: TextStyle(
                      fontSize: 13.sp,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  style: ElevatedButton.styleFrom(
                    backgroundColor: primary,
                    foregroundColor: theme.colorScheme.onPrimary,
                    padding: EdgeInsets.symmetric(vertical: 10.w),
                    shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(10.r),
                    ),
                  ),
                ),
              ),
              SizedBox(width: 8.w),
              Expanded(
                child: OutlinedButton.icon(
                  onPressed: _openExchangeAccounts,
                  icon: Icon(Icons.account_balance_outlined, size: 16.sp),
                  label: CopyText(
                    'screen.exchange_onboarding.banner.goToAccounts',
                    fallback: 'Go to Accounts',
                    style: TextStyle(
                      fontSize: 13.sp,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  style: OutlinedButton.styleFrom(
                    padding: EdgeInsets.symmetric(vertical: 10.w),
                    shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(10.r),
                    ),
                  ),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _buildTabBar(BuildContext context) {
    final theme = Theme.of(context);
    final isDark = theme.brightness == Brightness.dark;

    return Container(
      height: 44,
      decoration: BoxDecoration(
        color: isDark ? const Color(0xFF1A1F2E) : Colors.white,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(
          color: isDark
              ? Colors.white.withValues(alpha: 0.08)
              : Colors.black.withValues(alpha: 0.05),
        ),
      ),
      child: TabBar(
        controller: _tabController,
        indicator: BoxDecoration(
          borderRadius: BorderRadius.circular(10),
          color: theme.colorScheme.primary,
        ),
        indicatorSize: TabBarIndicatorSize.tab,
        indicatorPadding: EdgeInsets.all(4),
        dividerColor: Colors.transparent,
        labelColor: Colors.white,
        unselectedLabelColor: isDark ? Colors.white60 : Colors.black54,
        labelStyle: TextStyle(fontSize: 13.sp, fontWeight: FontWeight.w600),
        unselectedLabelStyle: TextStyle(
          fontSize: 13.sp,
          fontWeight: FontWeight.w500,
        ),
        tabs: [
          Tab(
            child: Row(
              mainAxisAlignment: MainAxisAlignment.center,
              children: [
                Icon(Icons.account_balance_wallet_outlined, size: 16.w),
                SizedBox(width: 6.w),
                CopyText('screen.portfolio.holdings', fallback: "Holdings"),
              ],
            ),
          ),
          Tab(
            child: Row(
              mainAxisAlignment: MainAxisAlignment.center,
              children: [
                Icon(Icons.show_chart_rounded, size: 16.w),
                SizedBox(width: 6.w),
                CopyText('screen.portfolio.positions', fallback: "Positions"),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildNoActiveAccountCard(BuildContext context) {
    final theme = Theme.of(context);
    final isDark = theme.brightness == Brightness.dark;
    final borderColor = isDark
        ? Colors.white.withValues(alpha: 0.08)
        : Colors.black.withValues(alpha: 0.06);

    return Container(
      padding: EdgeInsets.all(16.w),
      decoration: BoxDecoration(
        color: isDark ? const Color(0xFF1A1F2E) : Colors.white,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: borderColor),
        boxShadow: [
          BoxShadow(
            color: Colors.black.withValues(alpha: isDark ? 0.25 : 0.08),
            blurRadius: 12,
            offset: const Offset(0, 4),
          ),
        ],
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Container(
                width: 36.w,
                height: 36.w,
                decoration: BoxDecoration(
                  color: theme.colorScheme.primary.withValues(alpha: 0.12),
                  shape: BoxShape.circle,
                ),
                child: Icon(
                  Icons.link,
                  color: theme.colorScheme.primary,
                  size: 18.sp,
                ),
              ),
              SizedBox(width: 12.w),
              Expanded(
                child: CopyText(
                  'screen.portfolio.no_active_exchange_account',
                  fallback: "No active exchange account",
                  style: theme.textTheme.titleMedium?.copyWith(
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
            ],
          ),
          SizedBox(height: 8.w),
          CopyText(
            'screen.portfolio.connect_an_exchange_account_to',
            fallback:
                "Connect an exchange account to sync balances and positions.",
            style: theme.textTheme.bodySmall?.copyWith(
              color: isDark ? Colors.white70 : Colors.black54,
              height: 1.45,
            ),
          ),
          SizedBox(height: 12.w),
          SizedBox(
            width: double.infinity,
            child: ElevatedButton.icon(
              onPressed: _openExchangeAccounts,
              icon: const Icon(Icons.add_link),
              label: CopyText(
                'screen.portfolio.connect_exchange',
                fallback: "Connect exchange",
              ),
              style: ElevatedButton.styleFrom(
                backgroundColor: theme.colorScheme.primary,
                foregroundColor: Colors.white,
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildPinnedHeader(
    BuildContext context,
    double topPadding,
    Color backgroundColor,
  ) {
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final isTablet = ResponsiveLayout.isTablet(context);
    final headerColor = _headerElevated && !isDark
        ? Colors.white
        : backgroundColor;
    return AnimatedContainer(
      duration: const Duration(milliseconds: 180),
      padding: EdgeInsets.only(left: 12.w, right: 12.w, top: topPadding),
      decoration: BoxDecoration(
        color: headerColor,
        border: _headerElevated
            ? Border(
                bottom: BorderSide(
                  color: isDark
                      ? Colors.white.withValues(alpha: 0.1)
                      : Colors.black.withValues(alpha: 0.08),
                  width: 1,
                ),
              )
            : null,
        boxShadow: _headerElevated
            ? (isDark
                  ? []
                  : const [
                      BoxShadow(
                        color: Color(0x14000000),
                        blurRadius: 10,
                        offset: Offset(0, 1),
                      ),
                    ])
            : null,
      ),
      height: topPadding + 56,
      child: _buildHeaderContent(context, isDark, isTablet),
    );
  }

  Widget _buildHeaderContent(BuildContext context, bool isDark, bool isTablet) {
    return SizedBox(
      height: 56,
      child: Row(
        children: [
          if (!isTablet)
            _buildHeaderIcon(
              icon: Icons.menu,
              onTap: () {
                showModalBottomSheet(
                  context: context,
                  isScrollControlled: true,
                  backgroundColor: Colors.transparent,
                  builder: (context) => const QuickMenuDrawer(),
                );
              },
              isDark: isDark,
              tooltip: 'Menu',
            ),
          const Spacer(),
          ValueListenableBuilder<int>(
            valueListenable: NotificationService.instance.unreadCountNotifier,
            builder: (context, unreadCount, child) {
              return _buildNotificationIcon(
                unreadCount: unreadCount,
                isDark: isDark,
              );
            },
          ),
          SizedBox(width: 4.w),
          _buildHeaderIcon(
            icon: Icons.qr_code_scanner,
            onTap: () {
              Navigator.pushNamed(context, '/scan-qr');
            },
            isDark: isDark,
            tooltip: 'Scan',
          ),
          SizedBox(width: 4.w),
          _buildHeaderIcon(
            icon: _signingOut ? Icons.hourglass_top : Icons.logout,
            onTap: _signingOut ? null : _signOut,
            isDark: isDark,
            highlight: true,
            tooltip: 'Logout',
          ),
        ],
      ),
    );
  }

  Widget _buildHeaderIcon({
    required IconData icon,
    required VoidCallback? onTap,
    required bool isDark,
    required String tooltip,
    bool highlight = false,
  }) {
    return IconButton(
      onPressed: onTap,
      tooltip: tooltip,
      icon: Icon(
        icon,
        size: 20.w,
        color: highlight
            ? Theme.of(context).colorScheme.primary
            : (isDark ? Colors.white : Colors.black87),
      ),
    );
  }

  Widget _buildNotificationIcon({
    required int unreadCount,
    required bool isDark,
  }) {
    final normalized = unreadCount < 0 ? 0 : unreadCount;
    final badgeText = normalized > 99 ? '99+' : normalized.toString();
    return Stack(
      clipBehavior: Clip.none,
      children: [
        _buildHeaderIcon(
          icon: Icons.notifications_none,
          onTap: () {
            Navigator.pushNamed(context, '/push-history');
          },
          isDark: isDark,
          tooltip: 'Notifications',
        ),
        if (normalized > 0)
          Positioned(
            right: 4,
            top: 4,
            child: Container(
              padding: EdgeInsets.symmetric(horizontal: 5, vertical: 2),
              decoration: BoxDecoration(
                color: Colors.redAccent,
                borderRadius: BorderRadius.circular(10),
                border: Border.all(
                  color: isDark ? const Color(0xFF0D1117) : Colors.white,
                  width: 1,
                ),
              ),
              constraints: BoxConstraints(minWidth: 18, minHeight: 16),
              child: Text(
                badgeText,
                textAlign: TextAlign.center,
                style: TextStyle(
                  color: Colors.white,
                  fontSize: 10.sp,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ),
          ),
      ],
    );
  }

  Widget _buildErrorState(BuildContext context) {
    final theme = Theme.of(context);
    final isDark = theme.brightness == Brightness.dark;

    return Center(
      child: Padding(
        padding: EdgeInsets.all(32.w),
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            Icon(
              Icons.error_outline_rounded,
              size: 64.w,
              color: theme.colorScheme.error.withValues(alpha: 0.7),
            ),
            SizedBox(height: 16),
            CopyText(
              'screen.portfolio.failed_to_load_portfolio',
              fallback: "Failed to load portfolio",
              style: TextStyle(
                fontSize: 18.sp,
                fontWeight: FontWeight.w600,
                color: isDark ? Colors.white : Colors.black87,
              ),
            ),
            SizedBox(height: 8),
            Text(
              _error ?? 'Unknown error occurred',
              textAlign: TextAlign.center,
              style: TextStyle(
                fontSize: 13.sp,
                color: isDark ? Colors.white54 : Colors.black54,
              ),
            ),
            SizedBox(height: 24),
            ElevatedButton.icon(
              onPressed: _loadData,
              icon: Icon(Icons.refresh_rounded, size: 18.w),
              label: CopyText(
                'screen.portfolio.try_again',
                fallback: "Try again",
                style: TextStyle(fontSize: 14.sp, fontWeight: FontWeight.w600),
              ),
              style: ElevatedButton.styleFrom(
                backgroundColor: theme.colorScheme.primary,
                foregroundColor: Colors.white,
                padding: EdgeInsets.symmetric(horizontal: 24.w, vertical: 12),
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(12),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _AggregatedTotals {
  double free = 0;
  double locked = 0;
  double quantity = 0;
  double value = 0;
}

class _FixedHeaderDelegate extends SliverPersistentHeaderDelegate {
  final double height;
  final Widget child;

  _FixedHeaderDelegate({required this.height, required this.child});

  @override
  double get minExtent => height;

  @override
  double get maxExtent => height;

  @override
  Widget build(
    BuildContext context,
    double shrinkOffset,
    bool overlapsContent,
  ) {
    return child;
  }

  @override
  bool shouldRebuild(covariant _FixedHeaderDelegate oldDelegate) {
    return height != oldDelegate.height || child != oldDelegate.child;
  }
}

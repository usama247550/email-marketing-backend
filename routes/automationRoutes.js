const express = require('express');
const router  = express.Router();
const {
  getAllAutomations,
  getAutomationById,
  createAutomation,
  updateAutomation,
  deleteAutomation,
  runAutomationNow,
} = require('../controllers/automationController');

router.get('/',    getAllAutomations);
router.get('/:id', getAutomationById);
router.post('/',   createAutomation);
router.post('/:id/run', runAutomationNow);
router.put('/:id', updateAutomation);
router.delete('/:id', deleteAutomation);

module.exports = router;

/*
  Mocks for the use cases.
*/
/* eslint-disable */

class UserUseCaseMock {
  async createUser(userObj) {
    return {}
  }

  async getAllUsers() {
    return true
  }

  async getUser(params) {
    return true
  }

  async updateUser(existingUser, newData) {
    return true
  }

  async deleteUser(user) {
    return true
  }

  async authUser(login, passwd) {
    return {
      generateToken: () => {}
    }
  }
}

class IpfsUseCaseMock {
  constructor () {
    this.pinTrackerCnt = 0
    this.retryQueue = {
      validationQueue: {
        size: 0
      }
    }
  }

  async processPinClaim () {
    return true
  }

  async pinCid() {
    return true
  }

  async getPinStatus() {
    return true
  }

  async getPinByPayment () {
    return true
  }

  async getPinByClaim () {
    return true
  }

  async hasBlock () {
    return { has: false }
  }

  async downloadFile() {
    return true
  }
  async downloadCid() {
    return true
  }

  async getPinClaims() {
    return true
  }

  async getPoolRegistry () {
    return { success: true, epochs: [] }
  }

  async pinCidForTimerController() {
    return true
  }

  async retryMirrorForPin () {
    return null
  }

  pinIsBeingTracked () {
    return false
  }

  getPaymentAddress () {
    return {
      address: 'bitcoincash:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9utzcvkjcr',
      satsPerMb: 2000
    }
  }
  async pinLocalFile() {
    return {}
  }
  getUnprocessedPins() {
    return true
  }
}

class UsageUseCaseMock {
  async cleanUsage() {
    return {}
  }

  async getRestSummary() {
    return true
  }

  async getTopIps(params) {
    return true
  }

  async getTopEndpoints(existingUser, newData) {
    return true
  }

  async clearUsage() {
    return true
  }

  async saveUsage() {
    return true
  }
}

class LocalUseCaseMock {
  async getAll () {
    return []
  }

  async deleteByCid () {
    return { CID: 'testCid', filename: 'test.txt', fileSize: 100 }
  }
}

class UseCasesMock {
  constuctor(localConfig = {}) {
    // this.user = new UserUseCaseMock(localConfig)
  }

  user = new UserUseCaseMock()
  ipfs = new IpfsUseCaseMock()
  usage = new UsageUseCaseMock()
  local = new LocalUseCaseMock()
}

export default UseCasesMock;
